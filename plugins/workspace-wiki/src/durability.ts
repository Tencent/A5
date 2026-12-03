import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { assertPathWithoutSymlink } from './paths.js';

/** Persist directory-entry changes made by rename/create on filesystems that
 * require an explicit directory fsync for crash durability. */
export async function syncDirectory(boundary: string, directory: string): Promise<void> {
  const target = await assertPathWithoutSymlink(boundary, directory);
  const handle = await fs.open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function atomicWriteText(
  boundary: string,
  file: string,
  value: string,
  mode = 0o644,
): Promise<void> {
  const target = await assertPathWithoutSymlink(boundary, file);
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  await assertPathWithoutSymlink(boundary, parent);
  const tmp = await assertPathWithoutSymlink(
    boundary,
    `${target}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await fs.open(tmp, 'wx', mode);
  try {
    await handle.writeFile(value, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await assertPathWithoutSymlink(boundary, target);
  await assertPathWithoutSymlink(boundary, tmp);
  await fs.rename(tmp, target);
  await syncDirectory(boundary, parent);
}

export async function atomicWriteJson(
  boundary: string,
  file: string,
  data: unknown,
  mode = 0o644,
): Promise<void> {
  await atomicWriteText(boundary, file, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export async function durableWriteText(
  boundary: string,
  file: string,
  value: string,
): Promise<void> {
  const target = await assertPathWithoutSymlink(boundary, file);
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  await assertPathWithoutSymlink(boundary, parent);
  const handle = await fs.open(target, 'w', 0o644);
  try {
    await handle.writeFile(value, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(boundary, parent);
}

export async function durableAppendText(
  boundary: string,
  file: string,
  value: string,
): Promise<void> {
  const target = await assertPathWithoutSymlink(boundary, file);
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  await assertPathWithoutSymlink(boundary, parent);
  const handle = await fs.open(target, 'a', 0o644);
  try {
    await handle.writeFile(value, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(boundary, parent);
}
