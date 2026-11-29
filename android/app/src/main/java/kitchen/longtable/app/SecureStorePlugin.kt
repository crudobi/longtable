package kitchen.longtable.app

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray

/**
 * SecureStore — the native half of Longtable's Keystore secret storage
 * (Wave 3, security H1).
 *
 * This class owns ONLY encrypted key/value storage. It holds no recipe
 * logic, no identity logic, and no knowledge of what the keys mean: the
 * JS layer (src/secrets/) decides which keys are secrets, migrates them
 * here, and reads them back through the in-memory mirror.
 *
 * Mechanism: AndroidX EncryptedSharedPreferences over a MasterKey held
 * in the Android Keystore (AES256_GCM). The encryption key never leaves
 * the Keystore; the file on disk (`longtable-secrets.xml`, app-private)
 * holds ciphertext only. `android:allowBackup="false"` is already set
 * in the manifest, so the ciphertext file is never backed up to a place
 * where the Keystore key does not exist (the classic unrestorable-
 * restore footgun: a backed-up ciphertext file without its Keystore
 * key decrypts to nothing).
 *
 * Failure mode is explicit, never silent: if EncryptedSharedPreferences
 * cannot be created (Keystore locked, corrupted, or unavailable on the
 * device), every method reports unavailable / rejects, and the JS layer
 * keeps the secrets in localStorage (degraded mode) instead of
 * pretending they are secured. A corrupted Keystore entry fails the
 * single read that hits it; the plugin does not delete anything.
 */
@CapacitorPlugin(name = "SecureStore")
class SecureStorePlugin : Plugin() {

    companion object {
        private const val TAG = "LongtableSecureStore"
        private const val PREFS_FILE = "longtable-secrets"
        /**
         * Plain (non-encrypted) metadata file holding ONLY key names
         * (L-NEW-6): `keys()` used to enumerate `EncryptedSharedPreferences.all`,
         * which decrypts every secret into native memory just to list
         * names. The names themselves are not secret (the JS layer
         * knows the fixed key list), so they live here as boolean flags.
         * The encrypted store stays authoritative for values; the meta
         * file is best-effort bookkeeping, backfilled once from the
         * encrypted store when it is empty (see keys()).
         */
        private const val META_PREFS_FILE = "longtable-secrets-meta"
    }

    @Volatile
    private var prefs: SharedPreferences? = null

    @Volatile
    private var metaPrefs: SharedPreferences? = null

    @Volatile
    private var initFailed: Boolean = false

    /**
     * Lazily create the encrypted preferences, once per process. The
     * MasterKey lives in the Android Keystore; creating it is a Keystore
     * operation, so a failure here means the device cannot do Keystore
     * storage at all right now — not a per-key problem.
     */
    @Synchronized
    private fun prefs(): SharedPreferences? {
        prefs?.let { return it }
        if (initFailed) return null
        return try {
            val masterKey = MasterKey.Builder(context, MasterKey.DEFAULT_MASTER_KEY_ALIAS)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                PREFS_FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            ).also { prefs = it }
        } catch (e: Exception) {
            Log.e(TAG, "EncryptedSharedPreferences init failed", e)
            initFailed = true
            null
        }
    }

    /**
     * Lazily create the plain metadata preferences (key names only,
     * never values). Plain SharedPreferences cannot fail the way the
     * encrypted store can, so this returns null only when the context
     * itself is unavailable.
     */
    @Synchronized
    private fun metaPrefs(): SharedPreferences? {
        metaPrefs?.let { return it }
        return try {
            context
                .getSharedPreferences(META_PREFS_FILE, Context.MODE_PRIVATE)
                .also { metaPrefs = it }
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore meta prefs init failed", e)
            null
        }
    }

    /** Record a key name in the metadata file (best-effort, never fatal). */
    private fun trackKey(key: String) {
        try {
            metaPrefs()?.edit()?.putBoolean(key, true)?.commit()
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore trackKey failed", e)
        }
    }

    /** Drop a key name from the metadata file (best-effort, never fatal). */
    private fun untrackKey(key: String) {
        try {
            metaPrefs()?.edit()?.remove(key)?.commit()
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore untrackKey failed", e)
        }
    }

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        val ret = JSObject()
        ret.put("available", prefs() != null)
        call.resolve(ret)
    }

    @PluginMethod
    fun get(call: PluginCall) {
        val key = call.getString("key")
        if (key.isNullOrEmpty()) {
            call.reject("key must be a non-empty string")
            return
        }
        val store = prefs()
        if (store == null) {
            call.reject("secure storage unavailable")
            return
        }
        try {
            val ret = JSObject()
            // Absent key resolves with value null (JS reads `?? null`);
            // a present-but-undecryptable value rejects instead of
            // returning garbage — the caller treats that as a failed
            // migration, never as an empty secret.
            ret.put("value", store.getString(key, null))
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore get failed", e)
            call.reject("secure storage read failed")
        }
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val key = call.getString("key")
        val value = call.getString("value")
        if (key.isNullOrEmpty() || value == null) {
            call.reject("key and value must be non-empty strings")
            return
        }
        val store = prefs()
        if (store == null) {
            call.reject("secure storage unavailable")
            return
        }
        try {
            // M-NEW-3: commit() is synchronous to disk; resolve means
            // on-disk. apply() is async-to-disk, so a force-stop after
            // resolve but before the apply worker ran lost the write —
            // and the JS read-back verified only the in-memory map, not
            // the disk. commit() returns false when the write did not
            // land; that rejects instead of resolving.
            if (!store.edit().putString(key, value).commit()) {
                call.reject("secure storage write failed")
                return
            }
            trackKey(key)
            call.resolve()
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore set failed", e)
            call.reject("secure storage write failed")
        }
    }

    @PluginMethod
    fun remove(call: PluginCall) {
        val key = call.getString("key")
        if (key.isNullOrEmpty()) {
            call.reject("key must be a non-empty string")
            return
        }
        val store = prefs()
        if (store == null) {
            call.reject("secure storage unavailable")
            return
        }
        try {
            // M-NEW-3: synchronous commit, same durability argument as set().
            if (!store.edit().remove(key).commit()) {
                call.reject("secure storage remove failed")
                return
            }
            untrackKey(key)
            call.resolve()
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore remove failed", e)
            call.reject("secure storage remove failed")
        }
    }

    @PluginMethod
    fun keys(call: PluginCall) {
        val store = prefs()
        if (store == null) {
            call.reject("secure storage unavailable")
            return
        }
        try {
            val ret = JSObject()
            // L-NEW-6: key names come from the plain metadata file, NOT
            // from EncryptedSharedPreferences.all — that call builds a
            // map of decrypted values for every entry, decrypting all
            // seven secrets into native memory just to list names.
            // One-time backfill: an install that predates the metadata
            // file has an empty meta file but entries in the encrypted
            // store, so the first keys() call copies the names over
            // (one decrypting enumeration, then never again). A store
            // with genuinely no keys backfills to empty, which is cheap.
            val meta = metaPrefs()
            val names: Set<String> =
                if (meta != null && meta.all.isEmpty()) {
                    val fromStore = store.all.keys
                    meta.edit().apply {
                        for (name in fromStore) putBoolean(name, true)
                    }.commit()
                    fromStore
                } else {
                    meta?.all?.keys ?: emptySet()
                }
            ret.put("keys", JSONArray(names.toList()))
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "SecureStore keys failed", e)
            call.reject("secure storage read failed")
        }
    }
}
