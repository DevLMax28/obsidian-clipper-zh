/**
 * 页面探针（在抖音页面的 MAIN world 执行，经 chrome.scripting.executeScript
 * 注入）：找出"用户正在看的那个 video 元素"，并读出它属于哪个视频。
 *
 * 为什么这样做："哪个视频在播"的旧判定靠 URL 参数（modal_id）和页面链接，
 * 但——
 * - 沉浸式 feed（关注/推荐）切换视频不改 URL，页面里也没有 /video/ 链接；
 * - 弹窗内的列表可以滑到相邻视频，URL 参数的更新存在时差；
 * - 链接启发式只能猜"离视口中心最近的链接"，猜不出就整条链路落空。
 * 真正知道答案的只有播放器自己。抖音 PC 站是 React 应用，播放器组件的
 * props 上就挂着当前视频的数据对象（实测路径 props.awemeInfo /
 * props.xgplayerConfig.awemeInfo），从 video 元素向上找即可同时拿到视频
 * id、时长与完整数据——与入口页形态（详情/弹窗/feed）无关。
 *
 * 组件数据读不到时的次级信号——时长指纹：桥收集到的 aweme 都带
 * video.duration，与 video 元素已解码的时长逐一比对，唯一匹配者即当前
 * 视频（群聊分享等"数据只在消息响应里"的入口靠这一级兜住）。
 *
 * 注意：本函数必须自包含（不得引用导入或模块级变量）——executeScript 只
 * 序列化函数体，在页面世界执行。
 */

export interface DouyinPageProbeVideo {
	/** 已解码的时长（秒）；元数据未就绪为 null */
	durationSec: number | null;
	/** 渐进式播放时的 http 直链；MSE 播放时为空（blob 地址无法复用） */
	currentSrc: string;
	/** 与视口交集占视口面积的比例 */
	visibleRatio: number;
	playing: boolean;
	/** 当前视频的原始数据对象（PC 站内驼峰形态，或桥里的接口形态） */
	aweme: any | null;
	/** 上述数据对象的视频 id；读不到为 null */
	awemeId: string | null;
}

export interface DouyinPageProbe {
	/** 按"正在观看"程度降序；没有占位的视频时为空数组 */
	videos: DouyinPageProbeVideo[];
}

/** 占视口面积低于该比例的视频不算"正在观看"（悬浮预览、侧栏推荐、小窗）。 */
const MIN_VISIBLE_RATIO = 0.15;
/** 时长指纹容差（秒）：实测 video.duration 与数据 duration、音轨 mvhd 三者相差 < 0.02s */
const DURATION_TOLERANCE_SEC = 0.5;

export function probeDouyinActiveVideo(): DouyinPageProbe {
	const isValidId = (value: unknown): boolean =>
		typeof value === "string"
			? /^\d{15,25}$/.test(value)
			: typeof value === "number" &&
				Number.isInteger(value) &&
				value >= 1e14;

	/** 在播放器组件的 props 里找"当前视频的数据对象"（带视频 id 且含 video 字段）。 */
	const findAwemeInComponent = (element: Element): any | null => {
		// 1) 最近的带 React fiber 句柄的 DOM 节点
		let node: any = element;
		let fiber: any = null;
		for (let hops = 0; node && hops < 30 && !fiber; hops += 1) {
			for (const key of Object.keys(node)) {
				if (key.indexOf("__reactFiber$") === 0) {
					fiber = node[key];
					break;
				}
			}
			node = node.parentElement;
		}
		if (!fiber) return null;
		// 2) 沿组件树向上逐层找；层内广度优先（命中即返回，越靠近播放器
		//    越可能是它自己的数据），限深限量防大对象拖慢页面
		const search = (root: any): any | null => {
			let frontier: any[] = [root];
			const seen = new WeakSet<object>();
			let visited = 0;
			for (let depth = 0; frontier.length && depth <= 4; depth += 1) {
				const next: any[] = [];
				for (const current of frontier) {
					if (!current || typeof current !== "object") continue;
					if (seen.has(current)) continue;
					seen.add(current);
					visited += 1;
					if (visited > 4000) return null;
					if (
						isValidId(current.awemeId ?? current.aweme_id) &&
						current.video &&
						typeof current.video === "object"
					) {
						return current;
					}
					for (const value of Object.values(current)) {
						if (value && typeof value === "object") next.push(value);
					}
				}
				frontier = next;
			}
			return null;
		};
		let current: any = fiber;
		for (let depth = 0; current && depth < 120; depth += 1) {
			const props = current.memoizedProps;
			if (props && typeof props === "object") {
				const hit = search(props);
				if (hit) return hit;
			}
			current = current.return;
		}
		return null;
	};

	/** 时长指纹：桥数据里时长唯一匹配的 aweme。 */
	const matchBridgeByDuration = (durationSec: number): any | null => {
		const byId = (window as any).__ocClipperDyBridge?.byId;
		if (!byId || typeof byId !== "object") return null;
		let matched: any = null;
		for (const entry of Object.values<any>(byId)) {
			const aweme = entry?.aweme;
			const durationMs = Number(aweme?.video?.duration);
			if (!durationMs) continue;
			if (Math.abs(durationMs / 1000 - durationSec) > DURATION_TOLERANCE_SEC) {
				continue;
			}
			// 多个不同视频时长相同 → 无法唯一归属，放弃
			if (matched && (matched.aweme_id ?? matched.awemeId) !== (aweme.aweme_id ?? aweme.awemeId)) {
				return null;
			}
			matched = aweme;
		}
		return matched;
	};

	const viewportWidth = Math.max(1, window.innerWidth);
	const viewportHeight = Math.max(1, window.innerHeight);
	const viewportArea = viewportWidth * viewportHeight;
	const candidates: Array<{
		element: HTMLVideoElement;
		entry: DouyinPageProbeVideo;
		score: number;
	}> = [];
	for (const element of Array.from(document.querySelectorAll("video"))) {
		const video = element as HTMLVideoElement;
		const rect = video.getBoundingClientRect();
		// 未布局的占位元素（实测页面底部常驻一个 0 高的空 video）
		if (rect.width < 2 || rect.height < 2) continue;
		// 元数据未就绪 = 还没有可观看的内容
		if (video.readyState < 1) continue;
		const source = video.currentSrc || video.src || "";
		if (!source && !video.srcObject) continue;
		const visibleWidth = Math.max(
			0,
			Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0),
		);
		const visibleHeight = Math.max(
			0,
			Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0),
		);
		const visibleRatio = (visibleWidth * visibleHeight) / viewportArea;
		if (visibleRatio < MIN_VISIBLE_RATIO) continue;
		const playing = !video.paused && !video.ended;
		candidates.push({
			element: video,
			// 正在播放的略加分：同屏两个可见视频时，占位相当则取在播的；
			// 占位悬殊时主播放器即使被用户暂停也优先
			score: visibleRatio + (playing ? 0.25 : 0),
			entry: {
				durationSec: Number.isFinite(video.duration) ? video.duration : null,
				currentSrc: /^https?:/i.test(source) ? source : "",
				visibleRatio,
				playing,
				aweme: null,
				awemeId: null,
			},
		});
	}
	candidates.sort((left, right) => right.score - left.score);
	// 只有排在前列的才值得做数据查找（有遍历成本）
	for (const { element, entry } of candidates.slice(0, 3)) {
		const aweme =
			findAwemeInComponent(element) ||
			(entry.durationSec != null
				? matchBridgeByDuration(entry.durationSec)
				: null);
		if (!aweme) continue;
		entry.aweme = aweme;
		entry.awemeId = String(aweme.awemeId ?? aweme.aweme_id ?? "") || null;
	}
	return { videos: candidates.map((item) => item.entry) };
}
