/** Vendored bz2@1.0.1 (MIT, SheetJS) with an output limit. Throws RangeError past maxOutput bytes. */
export function decompress(bytes: Uint8Array, checkCRC?: boolean, maxOutput?: number): Uint8Array
