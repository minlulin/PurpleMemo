export const enVault = {
  // Vault — the page whose copy carries the security contract, so it is on the
  // catalogue like every other page (B13). The no-recovery warning in
  // particular must not stay English-only.
  "vault.title": "Encrypted Vault",
  "vault.subtitle":
    "Per-item AES-256-GCM encrypted secrets derived via PBKDF2-SHA256 (600k iterations)",
  "vault.itemsAria": "Vault items",
  "vault.changePassword": "Change password",
  "vault.lock": "Lock vault",
  "vault.unavailable":
    "The vault could not be read, so Purple Memo does not know whether one exists yet. Your password and your secrets are unchanged.",
  "vault.setupHeading": "Set a vault password",
  "vault.noRecovery":
    "There is NO recovery. If you forget this password, your secrets cannot be recovered by anyone — not even on this machine. Store it somewhere safe before you continue.",
  "vault.passwordAtLeast": "Password (at least {min} characters)",
  "vault.confirmPassword": "Confirm password",
  "vault.settingUp": "Setting up…",
  "vault.setPassword": "Set password",
  "vault.lockedHeading": "Vault locked",
  "vault.lockedSubtitle":
    "Enter your vault password to decrypt and manage secrets.",
  "vault.password": "Password",
  "vault.unlocking": "Unlocking…",
  "vault.unlock": "Unlock",
  "vault.changeHeading": "Change vault password",
  "vault.currentPassword": "Current password",
  "vault.newPassword": "New password",
  "vault.confirmNewPassword": "Confirm new password",
  "vault.reencrypting": "Re-encrypting…",
  "vault.storedSecrets": "Stored Secrets",
  "vault.empty": "The vault is empty — add a secret.",
  "vault.updated": "updated {date}",
  "vault.reveal": "Reveal",
  "vault.hide": "Hide",
  "vault.edit": "Edit",
  "vault.deleteWhat": "secret",
  "vault.editHeading": "Edit secret",
  "vault.newHeading": "New secret",
  "vault.titleField": "Title",
  "vault.secretField": "Secret",
  "vault.titlePlaceholder": "e.g. Email login, Recovery seed",
  "vault.secretPlaceholder": "Password, note, recovery code…",
  "vault.save": "Save",
  "vault.addSecret": "Add secret",
  "vault.error.wrongPassword": "Wrong password — nothing was unlocked.",
  "vault.error.wrongItem": "Could not decrypt this item — wrong password.",
  "vault.error.passwordShort": "Password must be at least {min} characters.",
  "vault.error.noMatch": "Passwords do not match.",
  "vault.error.newPasswordShort":
    "New password must be at least {min} characters.",
  "vault.error.newNoMatch": "New passwords do not match.",
  "vault.error.wrongCurrent": "Wrong current password — nothing was changed.",
} as const;
