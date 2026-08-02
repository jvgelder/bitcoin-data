export class BitReader {
  position = 0;
  constructor(readonly bytes: Uint8Array) {}
  bit(): number {
    if (this.position >= this.bytes.length * 8) throw new Error('truncated bit stream');
    const value = (this.bytes[this.position >>> 3] >>> (7 - (this.position & 7))) & 1;
    this.position += 1;
    return value;
  }
  bits(count: number): bigint {
    let value = 0n;
    for (let i = 0; i < count; i += 1) value = (value << 1n) | BigInt(this.bit());
    return value;
  }
  finish(): void {
    if (Math.ceil(this.position / 8) !== this.bytes.length) throw new Error('bit stream length mismatch');
    while (this.position < this.bytes.length * 8) {
      if (this.bit() !== 0) throw new Error('nonzero bit stream padding');
    }
  }
}
