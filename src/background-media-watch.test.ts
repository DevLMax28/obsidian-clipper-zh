import { describe, expect, test, vi, beforeEach } from "vitest";
import {
	initMediaAudioWatch,
	listActiveAudioTrackUrls,
	__resetMediaAudioWatchForTest,
	ACTIVE_AUDIO_TRACK_TTL_MS,
} from "./background-media-watch";

/** webRequest/storage/tabs 的最小 browser mock（每用例重建）。 */
function installBrowserMock() {
	const listeners = {
		request: [] as Array<(d: any) => void>,
		tabRemoved: [] as Array<(tabId: number) => void>,
	};
	const sessionStore = new Map<string, any>();
	const mock = {
		webRequest: {
			onBeforeRequest: {
				addListener: (fn: (d: any) => void) => {
					listeners.request.push(fn);
				},
			},
		},
		tabs: {
			onRemoved: {
				addListener: (fn: (tabId: number) => void) => {
					listeners.tabRemoved.push(fn);
				},
			},
		},
		storage: {
			session: {
				get: async (key: string) =>
					sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {},
				set: async (obj: Record<string, any>) => {
					for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
				},
			},
		},
	};
	(globalThis as any).browser = mock;
	return {
		mock,
		fireRequest: (details: any) => {
			for (const fn of listeners.request) fn(details);
		},
		fireTabRemoved: (tabId: number) => {
			for (const fn of listeners.tabRemoved) fn(tabId);
		},
		sessionStore,
	};
}

const AUDIO_URL =
	"https://v26-web.douyinvod.com/aa4e/media-audio-und-mp4a/?a=6383&mime_type=video_mp4&br=49";
const NEXT_AUDIO_URL =
	"https://v11-weba.douyinvod.com/bb4e/media-audio-und-mp4a/?a=6383&mime_type=video_mp4&br=52";
const VIDEO_URL =
	"https://v26-web.douyinvod.com/529e/media-video-hvc1/?a=6383&mime_type=video_mp4&br=359";
const LEGACY_AUDIO_URL =
	"https://v3-web.douyinvod.com/obj/tos/audio.m4a?mime_type=audio_mp4&f=2";

beforeEach(() => {
	__resetMediaAudioWatchForTest();
});

describe("background-media-watch 网络层音轨观察器", () => {
	test("记录 douyinvod 音频轨（media-audio-* 路径形态），过滤视频轨/静态资源", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: VIDEO_URL, tabId: 7 });
		env.fireRequest({
			url: "https://lf3-douyin-pc-web.douyinstatic.com/obj/media/logo.svg",
			tabId: 7,
		});
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		expect(await listActiveAudioTrackUrls(7)).toEqual([AUDIO_URL]);
		expect(await listActiveAudioTrackUrls(8)).toEqual([]);
	});

	test("兼容详情页 mime_type=audio_mp4 参数形态", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: LEGACY_AUDIO_URL, tabId: 3 });
		expect(await listActiveAudioTrackUrls(3)).toEqual([LEGACY_AUDIO_URL]);
	});

	test("同 URL 重复请求去重（MSE 分段复用），tab 关闭清理", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		expect(await listActiveAudioTrackUrls(7)).toEqual([AUDIO_URL]);
		env.fireTabRemoved(7);
		expect(await listActiveAudioTrackUrls(7)).toEqual([]);
	});

	test("超龄记录（>4h）不再返回", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-11-14T12:00:00Z"));
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		vi.setSystemTime(
			new Date("2026-11-14T12:00:00Z").getTime() +
				ACTIVE_AUDIO_TRACK_TTL_MS +
				1000,
		);
		expect(await listActiveAudioTrackUrls(7)).toEqual([]);
		vi.useRealTimers();
	});

	test("service worker 重启后从 storage.session 恢复记录", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		// persistTracks 是 void 异步写：flush 微任务队列再模拟重启
		await new Promise((r) => setTimeout(r, 0));
		// SW 重启 = 内存单例清空（监听器登记状态一并丢失），
		// 但 storage.session 仍在 → 查询时自动恢复
		__resetMediaAudioWatchForTest();
		expect(await listActiveAudioTrackUrls(7)).toEqual([AUDIO_URL]);
	});

	test("无 webRequest API（如 Safari）时 no-op 不抛错", async () => {
		(globalThis as any).browser = {};
		expect(() => initMediaAudioWatch()).not.toThrow();
		expect(await listActiveAudioTrackUrls(1)).toEqual([]);
	});

	test("预加载相邻视频的音轨：按最近请求时间排序、同一文件只留一条", async () => {
		// 实测打开弹窗：先请求当前视频音轨，紧接着预加载下一个视频的音轨，
		// 之后当前视频持续分段请求——"最后加入的不等于当前在播的"
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		env.fireRequest({ url: NEXT_AUDIO_URL, tabId: 7 });
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		env.fireRequest({ url: AUDIO_URL, tabId: 7 });
		// 最新请求是当前视频的音轨 → 排最前
		expect(await listActiveAudioTrackUrls(7)).toEqual([AUDIO_URL, NEXT_AUDIO_URL]);
	});

	test("同一文件换了签名参数：只保留最新的一条", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		env.fireRequest({ url: `${AUDIO_URL}&sig=old`, tabId: 7 });
		env.fireRequest({ url: `${AUDIO_URL}&sig=new`, tabId: 7 });
		expect(await listActiveAudioTrackUrls(7)).toEqual([`${AUDIO_URL}&sig=new`]);
	});

	test("环形上限：每 tab 最多保留 24 个不同文件，丢最旧", async () => {
		const env = installBrowserMock();
		initMediaAudioWatch();
		for (let i = 0; i < 30; i++) {
			env.fireRequest({ url: AUDIO_URL.replace("/aa4e/", `/seg${i}/`), tabId: 7 });
		}
		const urls = await listActiveAudioTrackUrls(7);
		expect(urls).toHaveLength(24);
		expect(urls[0]).toContain("/seg29/");
		expect(urls[23]).toContain("/seg6/");
		expect(urls.some((url) => url.includes("/seg5/"))).toBe(false);
	});
});
