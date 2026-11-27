/**
 * MP4/fMP4 容器时长解析（纯函数）：读取 moov 里的总时长。
 *
 * 用途：网络层捕获到的音轨地址不含视频标识，需要把它解出来和预期时长比对
 * （时长指纹）才能确认"这就是当前视频的音轨"——同 tab 里播放器会预加载
 * 相邻视频的音轨，不校验就会转错视频。实测 DASH 音轨的 mvhd 即完整时长
 * （182.649s，与数据 duration 182647ms、video.duration 182.634 相差 <0.02s）。
 *
 * 取值优先级：mvhd（整段时长）→ mvex/mehd（分片流的 fragment 总时长）→
 * sidx（顶层索引，子段时长累加）。都读不到返回 null。
 */
export function parseMp4DurationSec(bytes: Uint8Array): number | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const length = bytes.byteLength;
	const typeAt = (offset: number): string =>
		String.fromCharCode(
			bytes[offset],
			bytes[offset + 1],
			bytes[offset + 2],
			bytes[offset + 3],
		);
	/** 读 box 头：返回 [数据区起点, box 结束位置]；非法返回 null。 */
	const boxAt = (position: number): [number, number] | null => {
		if (position + 8 > length) return null;
		let size = view.getUint32(position);
		let header = 8;
		if (size === 1) {
			if (position + 16 > length) return null;
			size = Number(view.getBigUint64(position + 8));
			header = 16;
		} else if (size === 0) {
			size = length - position;
		}
		if (size < header) return null;
		// 截断的尾部（Range 只取了部分）：按实际长度处理
		return [position + header, Math.min(position + size, length)];
	};

	/** mvhd：timescale + duration（v0 为 32 位，v1 为 64 位）。 */
	const readMvhd = (
		body: number,
		end: number,
	): { timescale: number; duration: number } | null => {
		if (bytes[body] === 1) {
			if (body + 32 > end) return null;
			return {
				timescale: view.getUint32(body + 20),
				duration: Number(view.getBigUint64(body + 24)),
			};
		}
		if (body + 20 > end) return null;
		return {
			timescale: view.getUint32(body + 12),
			duration: view.getUint32(body + 16),
		};
	};

	/** moov 数据区：mvhd 与 mvex/mehd。 */
	const readMoov = (
		start: number,
		end: number,
	): { timescale: number; mvhd: number; mehd: number } | null => {
		let position = start;
		let timescale = 0;
		let mvhd = 0;
		let mehd = 0;
		while (position + 8 <= end) {
			const box = boxAt(position);
			if (!box) break;
			const [body, boxEnd] = box;
			const type = typeAt(position + 4);
			if (type === "mvhd") {
				const parsed = readMvhd(body, boxEnd);
				if (parsed) {
					timescale = parsed.timescale;
					mvhd = parsed.duration;
				}
			} else if (type === "mvex") {
				let inner = body;
				while (inner + 8 <= boxEnd) {
					const sub = boxAt(inner);
					if (!sub) break;
					const [subBody, subEnd] = sub;
					if (typeAt(inner + 4) === "mehd") {
						if (bytes[subBody] === 1 && subBody + 12 <= subEnd) {
							mehd = Number(view.getBigUint64(subBody + 4));
						} else if (subBody + 8 <= subEnd) {
							mehd = view.getUint32(subBody + 4);
						}
					}
					inner = subEnd;
				}
			}
			position = boxEnd;
		}
		return timescale ? { timescale, mvhd, mehd } : null;
	};

	/**
	 * 顶层 sidx 索引：version/flags(4) reference_ID(4) timescale(4)
	 * earliest_presentation_time(4|8) first_offset(4|8) reserved(2)
	 * reference_count(2) refs[12 字节：type+size(4) subsegment_duration(4) sap(4)]
	 */
	const readSidx = (body: number, end: number): number => {
		if (body + 12 > end) return 0;
		const version = bytes[body];
		const timescale = view.getUint32(body + 8);
		let cursor = body + 12 + (version === 1 ? 16 : 8) + 2;
		if (cursor + 2 > end) return 0;
		const count = view.getUint16(cursor);
		cursor += 2;
		let total = 0;
		for (let i = 0; i < count && cursor + 12 <= end; i += 1) {
			total += view.getUint32(cursor + 4);
			cursor += 12;
		}
		return timescale ? total / timescale : 0;
	};

	let moov: ReturnType<typeof readMoov> = null;
	let sidxSec = 0;
	let position = 0;
	while (position + 8 <= length) {
		const box = boxAt(position);
		if (!box) break;
		const [body, boxEnd] = box;
		const type = typeAt(position + 4);
		if (type === "moov") {
			moov = readMoov(body, boxEnd);
		} else if (type === "sidx") {
			sidxSec = readSidx(body, boxEnd);
		}
		if (boxEnd <= position) break;
		position = boxEnd;
	}
	if (moov) {
		// 0 / 全 1（溢出标记）= 未知
		const mvhdSec =
			moov.mvhd && moov.mvhd < 0xffffffff ? moov.mvhd / moov.timescale : 0;
		const duration = mvhdSec || moov.mehd / moov.timescale || sidxSec;
		if (duration > 0) return duration;
	}
	return null;
}
