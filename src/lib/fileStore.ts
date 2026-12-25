import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

/**
 * Private files (lead magnets). Today a folder on this server; at handover a private cloud bucket takes its place
 * behind the same interface (one setting). Files are never served directly: our routes hand them out after a check.
 */
export interface FileStore {
  /** Saves a stream under a new random key; stops at maxBytes (throws FileTooLarge). Returns the key and size. */
  save(stream: Readable, extension: string, maxBytes: number): Promise<{ key: string; size: number }>;
  open(key: string): Readable;
  head(key: string, bytes: number): Promise<Buffer>;
  size(key: string): Promise<number | undefined>;
  remove(key: string): Promise<void>;
}

export class FileTooLarge extends Error {}

const KEY = /^[a-z0-9]{32}\.(pdf|epub)$/;

export function diskStore(root: string): FileStore {
  const dir = path.resolve(root, "lead-magnets");
  const full = (key: string) => {
    if (!KEY.test(key)) throw new Error("bad file key");
    return path.join(dir, key);
  };
  return {
    async save(stream, extension, maxBytes) {
      await fs.mkdir(dir, { recursive: true });
      const key = `${randomBytes(16).toString("hex")}.${extension}`;
      const target = full(key);
      const temp = `${target}.part`;
      let size = 0;
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stream.destroy(new FileTooLarge("too large"));
      });
      try {
        await pipeline(stream, createWriteStream(temp, { mode: 0o600 }));
        if ((stream as Readable & { truncated?: boolean }).truncated) throw new FileTooLarge("too large");
      } catch (error) {
        await fs.rm(temp, { force: true });
        throw error;
      }
      await fs.rename(temp, target);
      return { key, size };
    },
    open: (key) => createReadStream(full(key)),
    async head(key, bytes) {
      const handle = await fs.open(full(key), "r");
      try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    async size(key) {
      try {
        return (await fs.stat(full(key))).size;
      } catch {
        return undefined;
      }
    },
    async remove(key) {
      await fs.rm(full(key), { force: true });
    },
  };
}
