import { describe, expect, test } from "vitest";
import {
	collectAwemesFromJson,
	findAwemeById,
	getAwemeId,
	mayContainAwemes,
} from "./aweme-shapes";
import {
	douyinAwemeCompleteness,
	isTrustedDouyinTranscript,
	normalizeDouyinAweme,
} from "./douyin-aweme";
import { extractDouyinAwemeInfo } from "./douyin-extractor";

/**
 * 夹具取自 2026-11-27 真实页面数据（字段与层级照搬，地址截短）。
 * 同一时刻页面上并存两种字段形态，归一后应得到同一套候选音源。
 */

/** PC 站内形态（camelCase）：播放器组件 props、精选/详情页内联数据 */
const CAMEL = {
	awemeId: "7669413824977954801",
	awemeType: 0,
	createTime: 1785674558,
	desc: "人生代代无穷已 #诗词",
	authorInfo: { nickname: "夺好听" },
	images: [],
	video: {
		width: 1920,
		height: 1080,
		duration: 182647,
		dataSize: 8861230,
		uri: "v2800fgi0000d9njl17og65h26u2rcb0",
		playAddr: [
			{ src: "https://v26-web.douyinvod.com/a/video/tos/cn/ocLPb/?a=6383&br=379" },
			{ src: "https://v11-weba.douyinvod.com/b/video/tos/cn/ocLPb/?a=6383" },
		],
		playAddrSize: 8861230,
		playApi: "https://www.douyin.com/aweme/v1/play/?file_id=55dc&video_id=v2800",
		bitRateList: [
			{
				gearName: "1080_1_1",
				isH265: 1,
				format: "mp4",
				dataSize: 9639390,
				playAddr: [{ src: "https://v26-web.douyinvod.com/h265-1080/" }],
			},
			{
				// format=dash：纯视频轨，没有声音
				gearName: "adapt_low_540_0",
				isH265: 0,
				format: "dash",
				dataSize: 2420357,
				playAddr: [{ src: "https://v26-web.douyinvod.com/ogwPb/media-video-avc1/" }],
			},
			{
				gearName: "adapt_low_540_0",
				isH265: 0,
				format: "mp4",
				dataSize: 2420357,
				playAddr: [{ src: "https://v26-web.douyinvod.com/small-mp4/" }],
			},
		],
		bitRateAudioList: [
			{
				bitrate: 50868,
				mediaType: "audio",
				quality: "normal",
				size: 1161373,
				urlList: [
					{ src: "https://v26-web.douyinvod.com/audio-main/media-audio-und-mp4a/?a=6383" },
					{ src: "https://v11-weba.douyinvod.com/audio-back/media-audio-und-mp4a/" },
					{ src: "https://www.douyin.com/aweme/v1/play/?file_id=ff21" },
				],
			},
		],
		coverUrlList: [{ src: "https://p3.douyinpic.com/cover.jpeg" }],
	},
	music: {
		title: "@夺好听创作的原声",
		duration: 82,
		isOriginal: false,
		playUrl: {
			urlList: [
				"https://lf26-music-east.douyinstatic.com/obj/ies-music-hj/7604068516626729785.mp3",
			],
		},
	},
};

/** 站内接口形态（snake_case）：页面自身 XHR 的响应 */
const SNAKE_PC = {
	aweme_id: "7684752891006044346",
	aweme_type: 0,
	create_time: 1789245964,
	desc: "今日细雨绵绵",
	author: { nickname: "夺好听" },
	video: {
		duration: 127407,
		format: "dash",
		play_addr: {
			url_list: ["https://v26-web.douyinvod.com/muxed-1080/?a=6383"],
			data_size: 2295870,
			uri: "v2800fgi0000dairji7og65nn977ong0",
		},
		bit_rate: [
			{
				gear_name: "1080_1_1",
				format: "dash",
				is_h265: 1,
				play_addr: {
					url_list: ["https://v26-web.douyinvod.com/dash-1080/media-video-bytevc1/"],
				},
			},
			{
				gear_name: "low_540_0",
				format: "mp4",
				is_h265: 0,
				play_addr: {
					url_list: ["https://v26-web.douyinvod.com/low-mp4/"],
					data_size: 1567976,
				},
			},
			{
				gear_name: "720_1_1",
				format: "mp4",
				is_h265: 1,
				play_addr: {
					url_list: ["https://v26-web.douyinvod.com/720-mp4/"],
					data_size: 1537191,
				},
			},
		],
		bit_rate_audio: [
			{
				audio_quality: 6,
				audio_meta: {
					bitrate: 53732,
					media_type: "audio",
					format: "dash",
					size: 855732,
					file_id: "7da3d835",
					url_list: {
						main_url: "https://v26-web.douyinvod.com/audio-main/media-audio-und-mp4a/",
						backup_url: "https://v11-weba.douyinvod.com/audio-back/media-audio-und-mp4a/",
						fallback_url: "https://www.douyin.com/aweme/v1/play/?file_id=7da3d835",
					},
				},
			},
		],
		cla_info: {
			caption_infos: [
				{ caption_url: "https://v3-web.douyinvod.com/caption.vtt", lang: "zh" },
			],
		},
		origin_cover: { url_list: ["https://p3.douyinpic.com/cover2.jpeg"] },
	},
	music: {
		title: "@夺好听创作的原声",
		duration: 60,
		play_url: {
			url_list: ["https://lf9-music-east.douyinstatic.com/obj/ies-music-hj/77.mp3"],
			size: 900000,
		},
	},
};

/** 移动端公开接口形态：没有独立音轨，只有整段流 */
const SNAKE_MOBILE = {
	aweme_id: "7669413824977954801",
	aweme_type: 0,
	create_time: 1785674558,
	desc: "人生代代无穷已",
	author: { nickname: "夺好听" },
	video: {
		duration: 182647,
		bit_rate_audio: null,
		play_addr: {
			uri: "v2800fgi0000d9njl17og65h26u2rcb0",
			url_list: [
				"https://v5-jx-daily-cold.douyinvod.com/play-0/",
				"https://api-play-hl.amemv.com/aweme/v1/play/?video_id=v2800",
			],
			data_size: 4821577,
		},
		bit_rate: [
			{
				gear_name: "720_1_1",
				format: "mp4",
				is_h265: 1,
				play_addr: { url_list: ["https://v.douyinvod.com/720/"], data_size: 7437499 },
			},
			{
				gear_name: "540_2_1",
				format: "mp4",
				is_h265: 1,
				play_addr: { url_list: ["https://v.douyinvod.com/540/"], data_size: 2903079 },
			},
		],
	},
	music: {
		title: "@夺好听创作的原声",
		duration: 82,
		play_url: { url_list: ["https://lf26-music-east.douyinstatic.com/obj/ies-music-hj/76.mp3"] },
	},
};

describe("getAwemeId / collectAwemesFromJson 两种字段形态", () => {
	test("驼峰形态同样被识别", () => {
		expect(getAwemeId(CAMEL)).toBe("7669413824977954801");
		expect(getAwemeId(SNAKE_PC)).toBe("7684752891006044346");
		expect(getAwemeId({ awemeId: "123" })).toBeNull();
	});

	test("按内容特征收集：驼峰与下划线混合响应", () => {
		const json = {
			data: { aweme_detail: CAMEL, list: [SNAKE_PC, { aweme_id: "x" }] },
		};
		expect(collectAwemesFromJson(json).map(getAwemeId)).toEqual([
			"7669413824977954801",
			"7684752891006044346",
		]);
	});

	test("mayContainAwemes 预判两种字段名", () => {
		expect(mayContainAwemes('{"app":{"videoDetail":{"awemeId":"1"}}}')).toBe(true);
		expect(mayContainAwemes('{"aweme_id":"1"}')).toBe(true);
		expect(mayContainAwemes('{"foo":1}')).toBe(false);
	});
});

describe("findAwemeById", () => {
	test("按 id 在任意嵌套里定位，且优先带时长的完整对象", () => {
		const data = {
			app: {
				ref: { awemeId: "7669413824977954801", name: "引用型小对象" },
				videoDetail: CAMEL,
			},
		};
		expect(findAwemeById(data, "7669413824977954801")).toBe(CAMEL);
		expect(findAwemeById(data, "7000000000000000000")).toBeNull();
	});

	test("只有引用型对象时也返回它（总比没有强）", () => {
		expect(findAwemeById({ a: { awemeId: "7669413824977954801" } }, "7669413824977954801")).toEqual({
			awemeId: "7669413824977954801",
		});
	});
});

describe("normalizeDouyinAweme 归一", () => {
	test("PC 站内形态：独立音轨（bitRateAudioList）+ 整段流（体积小→大），排除纯视频轨", () => {
		const aweme = normalizeDouyinAweme(CAMEL)!;
		expect(aweme.awemeId).toBe("7669413824977954801");
		expect(aweme.author).toBe("夺好听");
		expect(aweme.createTimeSec).toBe(1785674558);
		expect(aweme.durationMs).toBe(182647);
		expect(aweme.isImageAlbum).toBe(false);
		expect(aweme.audioTracks).toEqual([
			{
				urls: [
					"https://v26-web.douyinvod.com/audio-main/media-audio-und-mp4a/?a=6383",
					"https://v11-weba.douyinvod.com/audio-back/media-audio-und-mp4a/",
					"https://www.douyin.com/aweme/v1/play/?file_id=ff21",
				],
				sizeBytes: 1161373,
			},
		]);
		expect(aweme.videoStreams.map((stream) => stream.urls[0])).toEqual([
			"https://v26-web.douyinvod.com/small-mp4/",
			"https://v26-web.douyinvod.com/a/video/tos/cn/ocLPb/?a=6383&br=379",
			"https://v26-web.douyinvod.com/h265-1080/",
		]);
		const allUrls = aweme.videoStreams.flatMap((stream) => stream.urls);
		expect(allUrls.some((url) => url.includes("media-video-"))).toBe(false);
		expect(aweme.musicUrl).toContain("ies-music-hj");
		expect(aweme.cover).toBe("https://p3.douyinpic.com/cover.jpeg");
	});

	test("站内接口形态：bit_rate_audio.audio_meta.url_list{main,backup,fallback}", () => {
		const aweme = normalizeDouyinAweme(SNAKE_PC)!;
		expect(aweme.audioTracks).toEqual([
			{
				urls: [
					"https://v26-web.douyinvod.com/audio-main/media-audio-und-mp4a/",
					"https://v11-weba.douyinvod.com/audio-back/media-audio-und-mp4a/",
					"https://www.douyin.com/aweme/v1/play/?file_id=7da3d835",
				],
				sizeBytes: 855732,
			},
		]);
		expect(aweme.videoStreams.map((stream) => stream.sizeBytes)).toEqual([
			1537191, 1567976, 2295870,
		]);
		expect(aweme.captions).toEqual([
			{ url: "https://v3-web.douyinvod.com/caption.vtt", lang: "zh" },
		]);
	});

	test("移动端公开接口形态：无独立音轨，整段流按体积排序", () => {
		const aweme = normalizeDouyinAweme(SNAKE_MOBILE)!;
		expect(aweme.audioTracks).toEqual([]);
		expect(aweme.videoStreams.map((stream) => stream.sizeBytes)).toEqual([
			2903079, 4821577, 7437499,
		]);
		expect(aweme.videoStreams[1].urls).toEqual([
			"https://v5-jx-daily-cold.douyinvod.com/play-0/",
			"https://api-play-hl.amemv.com/aweme/v1/play/?video_id=v2800",
		]);
	});

	test("降级数据：play_addr 里塞的是音乐 mp3 → 不算视频流", () => {
		const degraded = {
			aweme_id: "7680473341995535142",
			desc: "x",
			video: {
				duration: 0,
				play_addr: {
					url_list: ["https://sf11-cdn-tos.douyinstatic.com/obj/ies-music/7680473341995535142.mp3"],
				},
			},
			music: { play_url: { url_list: ["https://sf11-cdn-tos.douyinstatic.com/obj/ies-music/7680473341995535142.mp3"] } },
		};
		const aweme = normalizeDouyinAweme(degraded)!;
		expect(aweme.videoStreams).toEqual([]);
		expect(aweme.audioTracks).toEqual([]);
		expect(aweme.musicUrl).toContain(".mp3");
	});

	test("图集判定：images 非空且无时长；aweme_type=68 即使带时长也是图集", () => {
		expect(
			normalizeDouyinAweme({ aweme_id: "1".repeat(19), images: [{}, {}], video: { duration: 0 } })!
				.isImageAlbum,
		).toBe(true);
		expect(
			normalizeDouyinAweme({
				awemeId: "1".repeat(19),
				awemeType: 68,
				images: [{}, {}],
				video: { duration: 12881 },
			})!.isImageAlbum,
		).toBe(true);
		// 真视频的降级数据夹带封面图：有时长、非图集类型 → 仍按视频处理
		expect(
			normalizeDouyinAweme({ aweme_id: "1".repeat(19), images: [{}], video: { duration: 90000 } })!
				.isImageAlbum,
		).toBe(false);
	});

	test("完整度：有独立音轨 > 只有整段流 > 只有音乐", () => {
		const withTrack = normalizeDouyinAweme(SNAKE_PC)!;
		const streamOnly = normalizeDouyinAweme(SNAKE_MOBILE)!;
		const musicOnly = normalizeDouyinAweme({
			aweme_id: "1".repeat(19),
			video: { duration: 1000 },
			music: { play_url: { url_list: ["https://x/a.mp3"] } },
		})!;
		expect(douyinAwemeCompleteness(withTrack)).toBeGreaterThan(
			douyinAwemeCompleteness(streamOnly),
		);
		expect(douyinAwemeCompleteness(streamOnly)).toBeGreaterThan(
			douyinAwemeCompleteness(musicOnly),
		);
	});

	test("extractDouyinAwemeInfo：视频自带的声音可得，music 只是兜底字段", () => {
		const info = extractDouyinAwemeInfo(CAMEL)!;
		expect(info.title).toBe("人生代代无穷已 ＃诗词"); // hashtag 清洗后的首行
		expect(info.videoAudioAvailable).toBe(true);
		expect(info.audioTracks).toHaveLength(1);
		expect(info.musicUrl).toContain("ies-music-hj");
		const musicOnly = extractDouyinAwemeInfo({
			aweme_id: "1".repeat(19),
			video: {},
			music: { play_url: { url_list: ["https://x/a.mp3"] } },
		})!;
		expect(musicOnly.videoAudioAvailable).toBe(false);
	});
});

describe("isTrustedDouyinTranscript 成品可信度", () => {
	test("只有明确来自视频音轨的成品可信", () => {
		expect(isTrustedDouyinTranscript({ audioSource: "video" })).toBe(true);
		expect(isTrustedDouyinTranscript({ audioSource: "music" })).toBe(false);
		// 旧版成品没有 audioSource 字段：一律是 music 优先策略的产物
		expect(isTrustedDouyinTranscript({ schemaVersion: 2 })).toBe(false);
		expect(isTrustedDouyinTranscript(undefined)).toBe(false);
	});
});
