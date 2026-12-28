export function codeBlockLineCount(text: string): number {
  if (text.length === 0) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export function codeBlockLineNumbers(text: string, cap = 5000): string[] {
  const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  const total = Math.min(codeBlockLineCount(text), limit);
  const numbers: string[] = [];
  for (let i = 1; i <= total; i += 1) numbers.push(String(i));
  return numbers;
}
