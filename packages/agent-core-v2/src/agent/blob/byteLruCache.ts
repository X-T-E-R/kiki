import { LRUCache } from 'lru-cache';

export class ByteLruCache {
  private readonly cache: LRUCache<string, Buffer> | undefined;
  generation = 0;

  constructor(private readonly maxBytes: number) {
    if (maxBytes > 0) {
      this.cache = new LRUCache<string, Buffer>({
        maxSize: maxBytes,
        sizeCalculation: (value) => Math.max(1, value.byteLength),
      });
    }
  }

  get sizeBytes(): number {
    return this.cache?.calculatedSize ?? 0;
  }

  get maxSizeBytes(): number {
    return this.maxBytes;
  }

  get(key: string): Buffer | undefined {
    return this.cache?.get(key);
  }

  set(key: string, value: Buffer): void {
    if (this.cache === undefined) return;
    if (value.byteLength > this.maxBytes) {
      this.cache.delete(key);
      return;
    }
    const retained = value.buffer.byteLength === value.byteLength ? value : Buffer.allocUnsafeSlow(value.byteLength);
    if (retained !== value) value.copy(retained);
    this.cache.set(key, retained);
  }

  delete(key: string): boolean {
    return this.cache?.delete(key) ?? false;
  }

  deleteByPrefix(prefix: string): number {
    if (this.cache === undefined) return 0;
    let deleted = 0;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  clear(): void {
    this.generation++;
    this.cache?.clear();
  }
}
