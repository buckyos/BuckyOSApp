// 本地只查格式：小写字母开头，只含小写字母、数字和 "-"，不以 "-" 结尾。
// 长度下限（7 个字符）由 SN 服务器判定，因为服务器的白名单可以放行更短的名字。
const SN_USERNAME_REGEX = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

export function normalizeSnUsername(value: string): string {
    return value.trim().toLowerCase();
}

export function isLocallyValidSnUsername(value: string): boolean {
    const normalized = normalizeSnUsername(value);
    return SN_USERNAME_REGEX.test(normalized);
}
