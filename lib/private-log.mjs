import { appendFileSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';

const posixPermissions = process.platform !== 'win32';

export function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const settings = lstatSync(directory);
  if (!settings.isDirectory() || (posixPermissions && (settings.mode & 0o077))) throw new Error('private_log_directory_not_private');
}

export function appendLine(filename, line) {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
    | (posixPermissions ? (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0) : 0);
  const file = openSync(filename, flags, 0o600);
  try {
    const settings = fstatSync(file);
    if (!settings.isFile() || settings.nlink > 1) throw new Error('private_log_file_not_private');
    if (posixPermissions && (settings.mode & 0o077)) fchmodSync(file, 0o600);
    appendFileSync(file, line, 'utf8');
  } finally {
    closeSync(file);
  }
}
