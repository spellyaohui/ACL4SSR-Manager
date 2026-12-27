export const RULE_TYPES = [
  "DOMAIN",
  "DOMAIN-SUFFIX",
  "DOMAIN-KEYWORD",
  "IP-CIDR",
  "IP-CIDR6",
  "PROCESS-NAME",
  "GEOIP",
  "FINAL",
  "MATCH",
] as const;

export const RULE_MODES = ["PIN", "FILTER", "DIAGNOSE"] as const;

export type ClashRuleType = (typeof RULE_TYPES)[number];
export type RuleMode = (typeof RULE_MODES)[number];

export function supportsNoResolve(type: ClashRuleType) {
  return type === "IP-CIDR" || type === "IP-CIDR6" || type === "GEOIP";
}

export type ManagedRule = {
  id?: string;
  category: string;
  type: ClashRuleType;
  value: string;
  noResolve?: boolean;
  policyGroup: string;
  mode: RuleMode;
  enabled: boolean;
  priority: number;
  note?: string | null;
  remoteRulesetId?: string | null;
};

export type UpstreamRule = {
  type: ClashRuleType;
  value: string;
  noResolve?: boolean;
  raw: string;
};

export type UpstreamRulesetRef = {
  index: number;
  group: string;
  source: string;
  raw: string;
};

export type ExpandedUpstreamRule = UpstreamRule & {
  index: number;
  group: string;
  source: string;
};

export type DiagnosisStatus =
  | "NO_UPSTREAM_MATCH"
  | "SAME_GROUP"
  | "OVERRIDE_REQUIRED";

export type RuleDiagnosis = {
  rule: ManagedRule;
  status: DiagnosisStatus;
  firstMatch?: ExpandedUpstreamRule;
  recommendation: "PIN" | "FILTER" | "DIAGNOSE";
};

export type ParsedRuleImport = {
  rules: ManagedRule[];
  errors: Array<{ line: number; text: string; message: string }>;
};

export type RuleIdentity = Pick<ManagedRule, "type" | "value" | "noResolve">;

export type RemoteRulesetDedupeResult = {
  /** 待写入/更新的远程规则（已去掉本地重复与上游同组重复） */
  toApply: ManagedRule[];
  /** 远程文件内部重复去掉的条数 */
  skippedInternal: number;
  /** 与本地已有规则（非本远程源）重复而跳过 */
  skippedLocal: ManagedRule[];
  /** 上游已同策略覆盖而跳过 */
  skippedUpstream: ManagedRule[];
  /** 与上游异组，仍会导入，留给规则页处理 */
  overrideRequired: ManagedRule[];
};

export type SourceInput = {
  type: "SUBSCRIPTION" | "NODE" | "BULK";
  value: string;
  tag?: string | null;
  enabled: boolean;
  sortOrder: number;
};
