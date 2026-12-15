"use strict";

/**
 * parquet 读取封装。
 *
 * hyparquet 只提供 ESM 入口，本项目是 CommonJS（egg），
 * 所以用动态 import() 懒加载并缓存模块本身。
 *
 * 出于内存考虑按 rowStart/rowEnd 分块读取，避免一次性把整小时
 * 几十万行 swap 全部物化成对象数组。
 */

const { open } = require("node:fs/promises");

let libPromise = null;

async function loadLib() {
  if (!libPromise) {
    libPromise = (async () => {
      const hyparquet = await import("hyparquet");
      let compressors;
      try {
        const mod = await import("hyparquet-compressors");
        compressors = mod.compressors;
      } catch (error) {
        // 只有 SNAPPY / UNCOMPRESSED 能原生解压，其余编码会抛错，
        // 这里不阻断启动，交由具体文件的解析错误暴露问题。
        compressors = undefined;
      }
      return { hyparquet, compressors };
    })();
  }
  return libPromise;
}

function toArrayBuffer(buffer) {
  if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) {
    return buffer.buffer;
  }
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// parquetSchema 返回的是 schema 树根节点，这里只取顶层列名（数据源是扁平结构）
function topLevelColumns(hyparquet, metadata) {
  try {
    const root = hyparquet.parquetSchema(metadata);
    const children = (root && root.children) || [];
    return children.map((child) => child.element && child.element.name).filter(Boolean);
  } catch (error) {
    return [];
  }
}

async function readMetadata(buffer) {
  const { hyparquet } = await loadLib();
  const metadata = hyparquet.parquetMetadata(toArrayBuffer(buffer));
  return {
    numRows: Number(metadata.num_rows || 0),
    columns: topLevelColumns(hyparquet, metadata),
    codecs: (
      (metadata.row_groups && metadata.row_groups[0] && metadata.row_groups[0].columns) ||
      []
    )
      .map((column) => column.meta_data && column.meta_data.codec)
      .filter(Boolean),
    metadata,
  };
}

/**
 * 分块读取 parquet，按块把行数组交给 handler。
 * @param {Buffer|string} source 缓冲区或本地路径；采集用路径，不把整个小时读入内存
 * @param {string[]} columns 只读取需要的列
 * @param {(rows: object[]) => (void|Promise<void>)} handler
 */
async function readRows(source, columns, handler, options = {}) {
  const { hyparquet, compressors } = await loadLib();
  const handle = typeof source === "string" ? await open(source, "r") : null;
  try {
    // 用同一个文件句柄做定位读。直接读进 ArrayBuffer，避免流分片再 concat 一份。
    const file = handle ? {
      byteLength: (await handle.stat()).size,
      async slice(start, end) {
        const length = (end ?? this.byteLength) - start;
        const buffer = new ArrayBuffer(length);
        const view = new Uint8Array(buffer);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(view, offset, length - offset, start + offset);
          if (!bytesRead) throw new Error("unexpected end of parquet file");
          offset += bytesRead;
        }
        return buffer;
      },
    } : toArrayBuffer(source);
    const metadata = handle ? await hyparquet.parquetMetadataAsync(file) : hyparquet.parquetMetadata(file);
    const numRows = Number(metadata.num_rows || 0);
    const chunkSize = Math.max(1, Math.floor(Number(options.chunkSize) || 20000));
    const present = new Set(topLevelColumns(hyparquet, metadata));
    const wanted = columns && columns.length ? columns.filter((c) => present.has(c)) : undefined;

    let emitted = 0;
    let groupStart = 0;
    // 不跨物理行组分块，避免两个行组的列同时解码；复用 footer 元数据。
    for (const group of metadata.row_groups) {
      const groupEnd = groupStart + Number(group.num_rows);
      for (let start = groupStart; start < groupEnd; start += chunkSize) {
        const rows = await hyparquet.parquetReadObjects({
          file,
          metadata,
          columns: wanted,
          rowStart: start,
          rowEnd: Math.min(start + chunkSize, groupEnd),
          compressors,
        });
        if (rows.length) {
          emitted += rows.length;
          await handler(rows);
        }
      }
      groupStart = groupEnd;
    }
    return { numRows, emitted, columns: wanted || [...present] };
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = { readRows, readMetadata, toArrayBuffer };
