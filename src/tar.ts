// Deterministic zero-dependency ustar/PAX tar writer for SKILL.md bundles.

function isAscii(s: string): boolean {
  return /^[\x00-\x7f]*$/.test(s);
}

function splitUstar(path: string): { prefix: string; name: string } | null {
  if (!isAscii(path)) return null;
  if (path.length <= 100) return { prefix: "", name: path };
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    const nameLen = path.length - i - 1;
    if (i > 0 && i <= 155 && nameLen > 0 && nameLen <= 100) {
      return { prefix: path.slice(0, i), name: path.slice(i + 1) };
    }
  }
  return null;
}

function paxRecord(key: string, value: string): Buffer {
  const rest = ` ${key}=${value}\n`;
  const restBytes = Buffer.byteLength(rest, "utf8");
  let len = restBytes + 2;
  while (true) {
    const next = String(len).length + restBytes;
    if (next === len) break;
    len = next;
  }
  return Buffer.from(`${len}${rest}`, "utf8");
}

function buildHeader(
  name: string,
  prefix: string,
  size: number,
  typeflag: "0" | "x",
  mtime: number,
): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "ascii");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write(Math.max(0, Math.floor(mtime)).toString(8).padStart(11, "0") + "\0", 136, "ascii");
  h.write("        ", 148, "ascii"); // checksum placeholder (spaces)
  h.write(typeflag, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  if (prefix) h.write(prefix, 345, 155, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

function pad512(len: number): Buffer | null {
  const pad = (512 - (len % 512)) % 512;
  return pad ? Buffer.alloc(pad, 0) : null;
}

export function tarBuffer(
  files: { path: string; data: Buffer }[],
  opts?: { mtime?: number },
): Buffer {
  const mtime = opts?.mtime ?? Math.floor(Date.now() / 1000);
  const parts: Buffer[] = [];
  for (const f of files) {
    const split = splitUstar(f.path);
    if (split) {
      parts.push(buildHeader(split.name, split.prefix, f.data.length, "0", mtime));
    } else {
      const paxData = paxRecord("path", f.path);
      const asciiPath = f.path.replace(/[^\x20-\x7e]/g, "_");
      const fallbackName = asciiPath.slice(-100).replace(/^\/+/, "") || "file";
      const paxName = `PaxHeader/${fallbackName.slice(-89)}`.slice(0, 100);
      parts.push(buildHeader(paxName, "", paxData.length, "x", mtime));
      parts.push(paxData);
      const paxPad = pad512(paxData.length);
      if (paxPad) parts.push(paxPad);
      parts.push(buildHeader(fallbackName, "", f.data.length, "0", mtime));
    }
    parts.push(f.data);
    const dataPad = pad512(f.data.length);
    if (dataPad) parts.push(dataPad);
  }
  parts.push(Buffer.alloc(1024, 0)); // end-of-archive: two zero blocks
  return Buffer.concat(parts);
}
