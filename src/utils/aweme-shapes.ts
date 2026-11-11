/**
 * 从抖音接口响应中收集 aweme 对象（纯函数，桥与扩展侧共用）。
 *
 * 端点形状枚举（详情/列表/搜索）无法穷尽——综合搜索、群聊消息、未来新端点
 * 各有嵌套形状。通用策略：**按内容特征递归收集**——任何对象只要带合法
 * aweme_id 字段（≥15 位纯数字）即认定为 aweme 并收集，不关心它挂在响应
 * 的哪个位置。限深限量保证大响应的扫描成本可控。
 */

/** 合法 aweme_id：纯数字、≥15 位（抖音视频 id 实际为 19 位）。 */
function isValidAwemeId(value: unknown): boolean {
	return typeof value === "string"
		? /^\d{15,25}$/.test(value)
		: typeof value === "number" && Number.isInteger(value) && value >= 1e14;
}

const MAX_DEPTH = 8;
const MAX_COLLECT = 50;

export function collectAwemesFromJson(json: any): any[] {
	if (!json || typeof json !== "object") return [];
	const out: any[] = [];
	const seen = new Set<string>();

	const visit = (node: any, depth: number): void => {
		if (!node || typeof node !== "object" || out.length >= MAX_COLLECT) {
			return;
		}
		if (isValidAwemeId(node.aweme_id)) {
			const id = String(node.aweme_id);
			if (!seen.has(id)) {
				seen.add(id);
				out.push(node);
			}
			// aweme 内部不会再嵌套别的 aweme，剪枝
			return;
		}
		if (depth >= MAX_DEPTH) return;
		for (const value of Object.values(node)) {
			if (value && typeof value === "object") visit(value, depth + 1);
		}
	};

	visit(json, 0);
	return out;
}

/**
 * 响应文本的廉价预判（桥在 JSON.parse 前调用，决定是否值得解析）：
 * 含 aweme_id 字段名的响应才可能是 aweme 数据。字符串 includes 是 O(n)
 * 扫描，远低于 parse + 递归的成本。
 */
export function mayContainAwemes(text: string): boolean {
	return text.includes('"aweme_id"');
}

/**
 * 从流式/分块响应文本中切出所有顶层 JSON 对象（括号平衡扫描）。
 *
 * 抖音综合搜索走 SSE 风格自定义分块（十六进制长度行 + 紧凑 JSON 块，
 * 实测响应 ~680KB / 3 块）：整段 JSON.parse 必然失败。此函数扫描字符，
 * 遇 `{` 起栈、平衡时切出子串（正确跳过字符串字面量内的括号与转义），
 * 逐段尝试 parse，收集成功者。长度行不是 `{` 开头自然被跳过。
 */
export function extractJsonChunks(text: string): any[] {
	const chunks: any[] = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (depth > 0) {
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
			} else if (ch === '"') inString = true;
			else if (ch === "{") depth += 1;
			else if (ch === "}") {
				depth -= 1;
				if (depth === 0) {
					try {
						chunks.push(JSON.parse(text.slice(start, i + 1)));
					} catch {
						// 单块损坏不影响其余块
					}
					start = -1;
				}
			}
		} else if (ch === "{") {
			depth = 1;
			start = i;
		}
	}
	return chunks;
}
