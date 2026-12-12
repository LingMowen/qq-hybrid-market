// 把插件目录打成 zip，并打印指纹。
//
// 为什么自己写 zip 而不是调系统命令：Windows 的 Compress-Archive 和 Linux 的 zip
// 生成的字节流不一样，同一次发布在两台机器上算出来的 hash 就对不上，没法当校验值。
// 这里自己拼，zip 内时间戳固定成 1980-01-01，做到「同样内容 → 同样字节 → 同样 sha256」。
//
// 用法：
//   node scripts/pack.mjs plugins/LingMowen/group-admin
//   node scripts/pack.mjs --all
// 产物写到 dist/（已在 .gitignore 里）。
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { ROOT, findPlugins, listFiles, dirFingerprint } from './lib.mjs';

// ─── CRC32（zip 每个文件都要带） ─────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// 固定的 DOS 时间：1980-01-01 00:00:00（zip 能表示的最小值），保证可复现
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

function zipDir(dir, prefix) {
  const entries = [];
  const locals = [];
  let offset = 0;

  for (const rel of listFiles(dir)) {
    const data = readFileSync(join(dir, rel));
    const name = Buffer.from(`${prefix}/${rel}`, 'utf8');
    const packed = deflateRawSync(data, { level: 9 });
    const useDeflate = packed.length < data.length;
    const body = useDeflate ? packed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    // 本地文件头
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // 需要的版本
    lfh.writeUInt16LE(0x0800, 6); // 通用标志：文件名 UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_TIME, 10);
    lfh.writeUInt16LE(DOS_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(name.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, name, body);

    // 中央目录项（先记下来，最后统一写）
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DOS_TIME, 12);
    cdh.writeUInt16LE(DOS_DATE, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(0, 30); // extra
    cdh.writeUInt16LE(0, 34); // comment
    cdh.writeUInt16LE(0, 36); // disk
    cdh.writeUInt16LE(0, 38); // internal attrs
    cdh.writeUInt32LE(0o644 << 16, 40); // external attrs：普通文件
    cdh.writeUInt32LE(offset, 42);
    entries.push(cdh, name);

    offset += lfh.length + name.length + body.length;
  }

  const central = Buffer.concat(entries);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length / 2, 8);
  eocd.writeUInt16LE(entries.length / 2, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, central, eocd]);
}

function packOne(p) {
  const version = p.plugin?.version ?? '0.0.0';
  const zip = zipDir(p.dir, p.id);
  mkdirSync(join(ROOT, 'dist'), { recursive: true });
  const out = join(ROOT, 'dist', `${p.author}-${p.id}-${version}.zip`);
  writeFileSync(out, zip);

  const sha = createHash('sha256').update(zip).digest('hex');
  console.log(`${basename(out)}`);
  console.log(`  体积     ${Math.round(zip.length / 1024)}KB`);
  console.log(`  文件指纹 ${dirFingerprint(p.dir)}`);
  console.log(`  zip指纹  ${sha}`);
  console.log(`  路径     ${out}`);
  return out;
}

const args = process.argv.slice(2);
const all = args.includes('--all');
const targets = all ? findPlugins() : findPlugins().filter((p) => args.includes(p.relPath));

if (targets.length === 0) {
  console.error('用法：node scripts/pack.mjs <插件路径...> | --all');
  console.error(`可用的插件路径：\n${findPlugins().map((p) => `  ${p.relPath}`).join('\n')}`);
  process.exit(1);
}

for (const p of targets) {
  const files = listFiles(p.dir);
  if (files.length === 0) {
    console.error(`✗ ${p.relPath} 是空目录`);
    process.exitCode = 1;
    continue;
  }
  packOne(p);
}
