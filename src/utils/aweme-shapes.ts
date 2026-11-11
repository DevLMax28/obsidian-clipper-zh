/**
 * 从抖音接口响应中按形状收集 aweme 对象（纯函数，桥与扩展侧共用）。
 *
 * 已知响应形状（端点会迁移，按"能找到带 aweme_id 的对象"枚举，而非按端点）：
 * - 详情：{aweme_detail} / {data: {aweme_detail}}
 * - 列表：{aweme_list} / {data: {aweme_list}}
 * - 搜索：{data: [{aweme_info}, ...]}（搜索结果的条目挂在 aweme_info 字段）
 */
export function collectAwemesFromJson(json: any): any[] {
	const out: any[] = [];
	if (!json || typeof json !== "object") return out;
	if (json?.aweme_detail) out.push(json.aweme_detail);
	if (json?.data?.aweme_detail) out.push(json.data.aweme_detail);
	if (Array.isArray(json?.aweme_list)) out.push(...json.aweme_list);
	if (Array.isArray(json?.data?.aweme_list))
		out.push(...json.data.aweme_list);
	if (Array.isArray(json?.data)) {
		for (const item of json.data) {
			if (item?.aweme_info?.aweme_id) out.push(item.aweme_info);
		}
	}
	return out.filter((aweme) => Boolean(aweme?.aweme_id));
}
