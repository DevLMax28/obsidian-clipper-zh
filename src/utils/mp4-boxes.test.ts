import { describe, expect, test } from "vitest";
import { parseMp4DurationSec } from "./mp4-boxes";

// ── 测试用的 box 构造器 ──────────────────────────────────────────────────────

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function u32(value: number): Uint8Array {
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setUint32(0, value);
	return bytes;
}

function u64(value: number): Uint8Array {
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
	return bytes;
}

function u16(value: number): Uint8Array {
	const bytes = new Uint8Array(2);
	new DataView(bytes.buffer).setUint16(0, value);
	return bytes;
}

const FLAGS = new Uint8Array([0, 0, 0, 0]);

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
	const body = concat(payload);
	const head = new Uint8Array(8);
	new DataView(head.buffer).setUint32(0, 8 + body.length);
	for (let i = 0; i < 4; i += 1) head[4 + i] = type.charCodeAt(i);
	return concat([head, body]);
}

/** v0 mvhd：creation(4) modification(4) timescale(4) duration(4) + 后续定长字段 */
function mvhd(timescale: number, duration: number): Uint8Array {
	return box(
		"mvhd",
		FLAGS,
		u32(0),
		u32(0),
		u32(timescale),
		u32(duration),
		new Uint8Array(80),
	);
}

/** v1 mvhd：creation(8) modification(8) timescale(4) duration(8) */
function mvhdV1(timescale: number, duration: number): Uint8Array {
	return box(
		"mvhd",
		new Uint8Array([1, 0, 0, 0]),
		u64(0),
		u64(0),
		u32(timescale),
		u64(duration),
		new Uint8Array(80),
	);
}

/** sidx：reference_ID(4) timescale(4) earliest(4) first_offset(4) reserved(2) count(2) refs[] */
function sidx(timescale: number, durations: number[]): Uint8Array {
	const refs = durations.map((duration) =>
		concat([new Uint8Array([0x80, 0, 0, 1]), u32(duration), u32(0)]),
	);
	return box(
		"sidx",
		FLAGS,
		u32(1),
		u32(timescale),
		u32(0),
		u32(0),
		u16(0),
		u16(durations.length),
		...refs,
	);
}

const FTYP = box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d]), new Uint8Array(12));

describe("parseMp4DurationSec（时长指纹）", () => {
	test("整段 mp4：mvhd.duration / timescale", () => {
		const bytes = concat([
			FTYP,
			box("moov", mvhd(1000, 182_649), box("trak", u32(0))),
			box("mdat", new Uint8Array(64)),
		]);
		expect(parseMp4DurationSec(bytes)).toBeCloseTo(182.649, 3);
	});

	test("v1 mvhd（64 位时长）", () => {
		const bytes = concat([FTYP, box("moov", mvhdV1(44_100, 18_574_761))]);
		expect(parseMp4DurationSec(bytes)).toBeCloseTo(18_574_761 / 44_100, 9);
		// 64 位时长不能被截成 32 位（截断会得到 421.21 以外的值）
		expect(parseMp4DurationSec(bytes)).toBeGreaterThan(400);
	});

	test("分片流 mvhd 时长为 0：回退 mvex/mehd", () => {
		const mehd = box("mehd", FLAGS, u32(8_133_000));
		const bytes = concat([
			FTYP,
			box("moov", mvhd(44_100, 0), box("mvex", mehd)),
			box("moof", u32(0)),
		]);
		expect(parseMp4DurationSec(bytes)).toBeCloseTo(8133 / 44.1, 2);
	});

	test("无 mehd 时回退 sidx 子段时长累加", () => {
		const bytes = concat([
			FTYP,
			box("moov", mvhd(44_100, 0)),
			sidx(44_100, [220_500, 220_500, 100_000]),
		]);
		expect(parseMp4DurationSec(bytes)).toBeCloseTo(541_000 / 44_100, 3);
	});

	test("moov 在文件尾部的渐进式 mp4", () => {
		const bytes = concat([
			box("mdat", new Uint8Array(64)),
			box("moov", mvhd(48_000, 6_160_000)),
		]);
		expect(parseMp4DurationSec(bytes)).toBeCloseTo(6160 / 48, 3);
	});

	test("只取到头部（init segment 在前）同样可读", () => {
		const full = concat([
			FTYP,
			box("moov", mvhd(1000, 182_649)),
			sidx(1000, [1000]),
			box("moof", u32(0)),
			box("mdat", new Uint8Array(4096)),
		]);
		const head = full.slice(0, FTYP.length + 8 + 108 + 8 + 100);
		expect(parseMp4DurationSec(head)).toBeCloseTo(182.649, 3);
	});

	test("无 moov / 非容器数据返回 null", () => {
		expect(parseMp4DurationSec(new Uint8Array(64))).toBeNull();
		expect(
			parseMp4DurationSec(concat([FTYP, box("mdat", new Uint8Array(16))])),
		).toBeNull();
		// mvhd 时长为全 1（32 位溢出标记）且无其他来源
		expect(
			parseMp4DurationSec(concat([FTYP, box("moov", mvhd(1000, 0xffffffff))])),
		).toBeNull();
	});
});
