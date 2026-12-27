const LEVEL_TOKENS = {
  light: ["light", "instant", "sofort", "leicht", "最速", "軽", "轻", "极速", "즉시"],
  standard: ["standard", "medium", "mittel", "中程度", "标准", "中", "중간"],
  extended: ["extended", "high", "hoch", "erweitert", "高い", "扩展", "深度", "加强", "高", "높음"],
  "extra-high": ["extra high", "sehr hoch", "非常に高い", "超高", "極高", "极高", "매우 높음"],
  heavy: ["heavy", "schwer", "重度", "加重"],
  max: ["max", "最大"],
};
const effortSuffix = [...Object.values(LEVEL_TOKENS).flat(), "pro"]
  .sort((a, b) => b.length - a.length)
  .join("|");
export const namedEffortSuffix = new RegExp(" (" + effortSuffix + ")$", "i");

// Both page expressions must recognize the same version badge and localized effort.
export const pickerEffortLabels = `
    const LEVEL_TOKENS = ${JSON.stringify(LEVEL_TOKENS)};
    // Pro is a tier you can request, but it is also a MODEL name, so it must never
    // be used to decide whether a control or a menu is an effort owner: a model pill
    // reading "Pro" would be claimed as the effort pill, and a model menu listing
    // "Instant"/"Pro" would look like a tier list. Keep it to target matching only.
    const TARGET_LEVEL_TOKENS = { ...LEVEL_TOKENS, pro: ['pro'] };
    const normalizeAstraLabel = (value) =>
      String(value ?? '')
        .normalize('NFC')
        .toLowerCase()
        .split(String.fromCharCode(9)).join(' ')
        .split(String.fromCharCode(10)).join(' ')
        .split(String.fromCharCode(13)).join(' ')
        .split(String.fromCharCode(12)).join(' ')
        .split(' ').filter(Boolean).join(' ');
    const isGpt6EffortBadge = (label) =>
      Object.values(TARGET_LEVEL_TOKENS).some((tokens) =>
        tokens.some((token) => {
          // Do not use the generic matcher here: ownership needs an exact
          // version prefix plus a known localized tier, not token containment.
          const tier = normalizeAstraLabel(token);
          const observed = normalizeAstraLabel(label).replace(/extra[-‐‑–]high/g, 'extra high');
          return observed === '6 ' + tier || observed === '6' + tier;
        }),
      );
    const namedGpt6Identity = value => normalizeAstraLabel(value)
      .replace(${namedEffortSuffix}, '')
      .replace(/[^a-z0-9]+/g, ' ').trim()
      .replace(/^(?:chatgpt |gpt )/, '')
      .replace(/ (?:extra high|light|instant|standard|medium|extended|high|heavy|max|pro)$/, '');
`;
