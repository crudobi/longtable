import { useRef, useState } from 'react'
import type { Identity } from '../identity/identity'
import { getRepo } from '../store/repo'
import {
  BACKUP_MAX_FILE_BYTES,
  backupFileName,
  collectBackup,
  createEncryptedBackup,
  restoreBackup,
  type RestoreReport,
} from '../backup/backup'
import { collectExport, exportFileName, serializeExport } from '../backup/export'
import { shareOrDownloadFile } from '../backup/fileShare'
import { friendlyError } from '../friendlyError'
import { flushSecrets, secretKv } from '../secrets/secretStore'
import {
  loadLastBackup,
  recordBackup,
  type LastBackupRecord,
} from '../backup/lastBackup'
import { backdropClickProps, useModalBehavior } from './modalShell'
import { platformCopy } from '../platform'

interface Props {
  /**
   * The device identity, or null when it is damaged (H8): creating a
   * backup needs an identity to back up, but restoring one does not —
   * the restore replaces the damaged key. Export also works without
   * one (recipes + friends by name/DID only).
   */
  identity: Identity | null
  onClose: () => void
  /** The cookbook changed (a restore landed) — refresh the list. */
  onRestored: () => void
  /** How many recipes the cookbook holds now (U-L5): shown against
   * the last backup, so the panel can say when new recipes arrived
   * since it. */
  recipeCount?: number
  /** A backup was just created or restored — the app re-reads the
   * last-backup record (banner state). */
  onBackedUp?: () => void
}

/**
 * Backup & restore panel (Wave 3 C3).
 *
 * Two separate things, kept visibly separate so nobody mistakes one for
 * the other:
 *  - Export (.json, plaintext): recipes + friends by name/DID, readable
 *    by the app's own importer. NOT a full backup — no identity key, no
 *    vault, no pair secrets.
 *  - Encrypted backup (.ltbackup): everything, under a passphrase only
 *    the user knows. Restore REPLACES this device's data (the checkbox
 *    says so) and the app reloads afterwards so the restored identity
 *    and channels take effect.
 *
 * The passphrase lives only in this component's state for the duration
 * of one operation and is cleared afterwards; it is never stored, never
 * logged, and never leaves the device except inside the encrypted file.
 */
export function BackupPanel({ identity, onClose, onRestored, recipeCount, onBackedUp }: Props) {
  const [createPass, setCreatePass] = useState('')
  const [createConfirm, setCreateConfirm] = useState('')
  const [restorePass, setRestorePass] = useState('')
  const [restoreFileText, setRestoreFileText] = useState<string | null>(null)
  const [restoreFileName, setRestoreFileName] = useState('')
  const [replaceConfirmed, setReplaceConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  /**
   * Set after a successful restore: the app is running on the stale
   * in-memory identity until it reloads (the restored secret is in the
   * store, the old key is still signing). Interaction is blocked and
   * the app reloads immediately; the manual button stays as a fallback
   * for the case the automatic reload does not happen.
   */
  const [mustReload, setMustReload] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  // U-L5: when the last encrypted backup was made, if any. Loaded
  // once per open; updated in place after a create/restore here.
  const [lastBackup, setLastBackup] = useState<LastBackupRecord | null>(() =>
    loadLastBackup(),
  )
  const dialogRef = useRef<HTMLDivElement | null>(null)
  // After a successful restore the app is about to reload; Escape or a
  // backdrop click must not close the panel out from under the reload.
  useModalBehavior(dialogRef, () => {
    if (!mustReload) onClose()
  })

  const clearSecrets = () => {
    setCreatePass('')
    setCreateConfirm('')
    setRestorePass('')
  }

  const pickRestoreFile = async (file: File | null) => {
    setResult(null)
    setError(null)
    if (!file) {
      setRestoreFileText(null)
      setRestoreFileName('')
      return
    }
    // Size cap before reading: a multi-hundred-MB file cannot be a
    // backup anyway, and reading it into component state first would
    // waste the device's memory (sec L-NEW-2).
    if (file.size > BACKUP_MAX_FILE_BYTES) {
      setRestoreFileText(null)
      setRestoreFileName('')
      setError(
        `That file is too large (${(file.size / 1048576).toFixed(1)} MB; ` +
          `at most ${BACKUP_MAX_FILE_BYTES / 1048576} MB). Choose a real backup file.`,
      )
      return
    }
    try {
      setRestoreFileText(await file.text())
      setRestoreFileName(file.name)
    } catch {
      setError("That file couldn't be read on this device.")
    }
  }

  const doExport = async () => {
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      const exp = await collectExport(getRepo(), secretKv)
      const text = serializeExport(exp)
      const how = await shareOrDownloadFile(exportFileName(exp.exportedAt), text)
      setResult(
        `Exported ${exp.recipes.length} recipe${exp.recipes.length === 1 ? '' : 's'} ` +
          `and ${exp.friends.length} friend${exp.friends.length === 1 ? '' : 's'} ` +
          `(${how === 'shared' ? 'shared' : 'downloaded'}). ` +
          'This file is not a full backup — it holds no identity key, vault, or pair secrets.',
      )
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  const doCreateBackup = async () => {
    if (!identity) {
      setError('There is no device identity to back up right now.')
      return
    }
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      if (createPass !== createConfirm) {
        setError('The two passphrases do not match — type the same one twice.')
        return
      }
      const plain = await collectBackup(getRepo(), secretKv, identity)
      const text = await createEncryptedBackup(plain, createPass)
      const how = await shareOrDownloadFile(backupFileName(plain.exportedAt), text)
      setLastBackup(recordBackup(plain.recipes.length, plain.exportedAt))
      onBackedUp?.()
      setResult(
        `Backup ${how === 'shared' ? 'shared' : 'downloaded'}: ${plain.recipes.length} recipe` +
          `${plain.recipes.length === 1 ? '' : 's'}, ${plain.friends.length} friend` +
          `${plain.friends.length === 1 ? '' : 's'}, ${plain.shares.length} share` +
          `${plain.shares.length === 1 ? '' : 's'}. Keep the file and the passphrase ` +
          'somewhere safe — without the passphrase the backup cannot be opened.',
      )
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      clearSecrets()
      setBusy(false)
    }
  }

  const doRestore = async () => {
    if (!restoreFileText) {
      setError('Choose a backup file first.')
      return
    }
    if (!replaceConfirmed) {
      setError('Tick the replacement confirmation first — restore replaces everything on this device.')
      return
    }
    setBusy(true)
    setResult(null)
    setError(null)
    try {
      const report: RestoreReport = await restoreBackup(
        getRepo(),
        secretKv,
        restoreFileText,
        restorePass,
      )
      // Native: the restore wrote through secretKv, whose Keystore
      // persist is an async queue — drain it before reporting success,
      // or the reload below would migrate the still-damaged Keystore
      // values back over the restored ones (Wave 4A open item 2).
      await flushSecrets()
      const droppedParts: string[] = []
      if (report.droppedShares > 0) {
        droppedParts.push(
          `${report.droppedShares} orphan share${report.droppedShares === 1 ? '' : 's'}`,
        )
      }
      if (report.droppedReceived > 0) {
        droppedParts.push(
          `${report.droppedReceived} stale received-share entr${report.droppedReceived === 1 ? 'y' : 'ies'}`,
        )
      }
      if (report.droppedPublications > 0) {
        droppedParts.push(
          `${report.droppedPublications} publication${report.droppedPublications === 1 ? '' : 's'}`,
        )
      }
      const dropped =
        droppedParts.length > 0
          ? ` (${droppedParts.join(', ')} had no recipe to attach to and were left out.)`
          : ''
      const pubs =
        report.publications > 0
          ? `, ${report.publications} publication${report.publications === 1 ? '' : 's'}`
          : ''
      setResult(
        `Restored ${report.recipes} recipes, ${report.friends} friends, ` +
          `${report.shares} shares${pubs}, and the vault from the backup made ${report.exportedAt.slice(0, 10)}.${dropped} ` +
          'Reloading the app to use the restored identity…',
      )
      // The restored state came from the backup made at exportedAt —
      // that is the last backup this device now holds.
      setLastBackup(recordBackup(report.recipes, report.exportedAt))
      onBackedUp?.()
      onRestored()
      // Force the reload now: the app is still running on the stale
      // in-memory identity (old key signing, channels torn down), and
      // a manual button lets the user walk away without reloading.
      // Block interaction until the reload happens; if it throws (a
      // non-browser host), the manual button below stays available.
      setMustReload(true)
      try {
        window.location.reload()
      } catch {
        setResult(
          `Restored ${report.recipes} recipes, ${report.friends} friends, ` +
            `${report.shares} shares${pubs}, and the vault from the backup made ${report.exportedAt.slice(0, 10)}.${dropped} ` +
            'Reload the app to use the restored identity.',
        )
      }
    } catch (e) {
      setError(friendlyError(e))
    } finally {
      clearSecrets()
      setBusy(false)
    }
  }

  const reloadApp = () => {
    window.location.reload()
  }

  return (
    <div
      className="modal-backdrop"
      data-testid="backup-panel"
      {...backdropClickProps(() => {
        if (!mustReload) onClose()
      })}
    >
      <div className="modal modal-wide" role="dialog" aria-label="Backup and restore" ref={dialogRef} tabIndex={-1}>
        <h2>Backup &amp; restore</h2>
        <p className="muted">
          Your recipes, friends, and identity live only on {platformCopy().device} —
          there is no cloud copy. {platformCopy().lossWarning} Make a
          backup file now, keep it somewhere safe, and keep its
          passphrase somewhere separate.
        </p>
        <p className="muted" data-testid="last-backup-line">
          {lastBackup
            ? `Last backup: ${new Date(lastBackup.at).toLocaleDateString()} (${lastBackup.recipeCount} recipe${lastBackup.recipeCount === 1 ? '' : 's'}).`
            : 'No backup yet on this device.'}
          {lastBackup &&
            recipeCount !== undefined &&
            recipeCount > lastBackup.recipeCount &&
            ` You've added ${recipeCount - lastBackup.recipeCount} recipe${recipeCount - lastBackup.recipeCount === 1 ? '' : 's'} since then — back up again so the new ones are safe too.`}
        </p>

        <h3>Encrypted backup (.ltbackup)</h3>
        <label className="field-label" htmlFor="backup-passphrase">Backup passphrase</label>
        <input
          id="backup-passphrase"
          type="password"
          autoComplete="new-password"
          data-testid="backup-passphrase"
          value={createPass}
          onChange={(e) => setCreatePass(e.target.value)}
          placeholder="At least 12 characters"
        />
        <p className="muted">
          Use at least 12 characters — a phrase of several random words
          is best. Common passwords are refused.
        </p>
        <label className="field-label" htmlFor="backup-passphrase-confirm">Repeat the passphrase</label>
        <input
          id="backup-passphrase-confirm"
          type="password"
          autoComplete="new-password"
          data-testid="backup-passphrase-confirm"
          value={createConfirm}
          onChange={(e) => setCreateConfirm(e.target.value)}
          placeholder="Same passphrase again"
        />
        <div className="modal-actions">
          <button
            className="primary"
            data-testid="create-backup"
            disabled={busy || mustReload || !identity || !createPass || !createConfirm}
            onClick={() => void doCreateBackup()}
          >
            {busy ? 'Working…' : 'Create encrypted backup'}
          </button>
        </div>
        <details className="modal-details">
          <summary>What’s in the encrypted backup — and what isn’t</summary>
          <p className="muted">
            Identity key, friends and pair secrets, key vault, shares,
            all recipes, the publications list, hub configuration, and
            the secondary security state (used invites, pending
            revocations, device pins, and which recipes you received
            from friends). Protected by a passphrase only you know — it
            is never stored on this device, and without it the backup
            cannot be opened. There is no recovery. Not in the backup:
            the publishing sign-in, the public records themselves (they
            live on the publishing server), and local API settings.
            Restoring replaces the hubs with the backup&apos;s, signs
            out of publishing, and turns the local API off — sign in
            again after a restore.
            {!identity && (
              <>
                {' '}Creating a backup needs a working device identity, so
                it is unavailable until the identity is restored below.
              </>
            )}
          </p>
        </details>

        <h3>Export recipes (.json)</h3>
        <p className="muted">
          A readable file with your recipes and your friends by name and
          DID — <strong>not</strong> a full backup, and{' '}
          <strong>plaintext</strong>.
        </p>
        <div className="modal-actions">
          <button className="primary" data-testid="export-recipes" disabled={busy || mustReload} onClick={() => void doExport()}>
            {busy ? 'Working…' : 'Export recipes'}
          </button>
        </div>
        <details className="modal-details">
          <summary>What an export does and doesn’t hold</summary>
          <p className="muted">
            It opens in the app&apos;s Import panel. It holds no identity
            key, no key vault, and no pair secrets, so friends-only shares
            can&apos;t be restored from it alone. And it is plaintext:
            friends-only recipes are in it in full, so anyone holding the
            file can read their contents. A friends-only recipe imported
            back from it comes in as private, with no share keys —
            re-share it from the original if friends should see it.
          </p>
        </details>

        <h3>Restore from a backup</h3>
        <p className="muted">
          Restoring <strong>replaces everything on this device</strong>{' '}
          with what is in the backup file — including hub configuration.
          It also signs out of publishing and turns the local API off.
        </p>
        <label className="field-label" htmlFor="restore-file">Backup file</label>
        <input
          id="restore-file"
          ref={fileInputRef}
          type="file"
          accept=".ltbackup,application/json,.json"
          data-testid="restore-file"
          onChange={(e) => void pickRestoreFile(e.target.files?.[0] ?? null)}
        />
        {restoreFileName && <p className="muted">Chosen: {restoreFileName}</p>}
        <label className="field-label" htmlFor="restore-passphrase">Backup passphrase</label>
        <input
          id="restore-passphrase"
          type="password"
          autoComplete="off"
          data-testid="restore-passphrase"
          value={restorePass}
          onChange={(e) => setRestorePass(e.target.value)}
          placeholder="The passphrase the backup was made with"
        />
        <label className="field-label">
          <input
            type="checkbox"
            data-testid="restore-replace-confirm"
            checked={replaceConfirmed}
            onChange={(e) => setReplaceConfirmed(e.target.checked)}
          />{' '}
          I understand this replaces everything on this device with the backup.
        </label>
        <div className="modal-actions">
          <button
            className="primary"
            data-testid="run-restore"
            disabled={busy || mustReload || !restoreFileText || !restorePass || !replaceConfirmed}
            onClick={() => void doRestore()}
          >
            {busy ? 'Working…' : 'Restore from backup'}
          </button>
          {result && result.startsWith('Restored ') && (
            <button className="primary" data-testid="reload-after-restore" onClick={reloadApp}>
              Reload app
            </button>
          )}
          <button className="ghost" data-testid="close-backup" disabled={mustReload} onClick={onClose}>
            Close
          </button>
        </div>
        <details className="modal-details">
          <summary>How restore protects your current data</summary>
          <p className="muted">
            A wrong passphrase or a damaged file is caught before the
            replacement starts, so the restore refuses and your current
            data stays as it is. If something goes wrong once the
            replacement has started, the app puts your previous data back.
          </p>
        </details>

        {result && (
          <p className="status" data-testid="backup-result">{result}</p>
        )}
        {error && (
          <p className="status error" data-testid="backup-error">{error}</p>
        )}
      </div>
    </div>
  )
}
