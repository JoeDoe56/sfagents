/**
 * Images, audio and other binary data in MCP results: an image the model can
 * take is shown to it with the shell call's result, anything else is saved
 * where the agent's commands can open it.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hostToContainerPath, hostWorkspacesDir } from '../container/containers.js';

const FOLDER = 'mcp-files';
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-wav': 'wav', 'text/plain': 'txt', 'application/octet-stream': 'bin' };

/** Saves data under /workspaces/mcp-files; returns its path in the container. */
export function saveMcpFile(mime: string, data: Buffer): string {
  if (data.length > MAX_FILE_BYTES) throw new Error('it is larger than 50 MB');
  const type = mime.split(';')[0]!.trim().toLowerCase();
  const subtype = type.split('/')[1] ?? '';
  const extension = EXTENSIONS[type] ?? (/^[a-z0-9]{1,8}$/.test(subtype) ? subtype : 'bin');
  const root = fs.realpathSync(hostWorkspacesDir());
  const dir = path.join(root, FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  // Agents can write here: a link in the folder's place must not lead the file somewhere else.
  if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()) throw new Error(`/workspaces/${FOLDER} is not a plain folder`);
  const name = `${new Date().toISOString().slice(0, 10)}-${randomBytes(6).toString('hex')}.${extension}`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, data, { flag: 'wx' });
  if (process.getuid?.() === 0) for (const p of [dir, file]) fs.lchownSync(p, 1000, 1000);
  return hostToContainerPath(path.join(hostWorkspacesDir(), FOLDER, name), []) ?? `/workspaces/${FOLDER}/${name}`;
}
