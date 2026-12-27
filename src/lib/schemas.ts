import { REMOTE_SYNC_HOURS } from "./constants";
import { z } from "zod";

import { type ClashRuleType, RULE_MODES, RULE_TYPES, supportsNoResolve } from "./rules/types";

const OptionalRegexSchema = z
  .string()
  .max(500)
  .optional()
  .nullable()
  .refine((value) => {
    if (!value) return true;
    try {
      new RegExp(value);
      return true;
    } catch {
      return false;
    }
  }, "请输入有效的正则表达式");

export const ProfileCreateSchema = z.object({
  name: z.string().min(1).max(80).trim(),
  description: z.string().max(500).optional().nullable(),
  defaultTarget: z.string().min(1).max(40).default("clash"),
  upstreamConfigUrl: z.string().url().optional(),
  nodeExcludeRegex: OptionalRegexSchema,
  subscriptionInfoSourceId: z.string().max(100).optional().nullable(),
});

export const ProfileUpdateSchema = ProfileCreateSchema.partial();

export const SourceCreateSchema = z.object({
  name: z.string().min(1).max(100).trim(),
  type: z.enum(["SUBSCRIPTION", "NODE", "BULK"]),
  value: z.string().min(1).max(20000),
  manualUpdate: z.boolean().default(false),
  tag: z.string().max(80).optional().nullable(),
  enabled: z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
});

export const SourceUpdateSchema = SourceCreateSchema.partial();

const PolicyGroup = z.string().trim().min(1).max(100).regex(/^[^,\r\n]+$/, "策略组不能包含附加参数");
const RuleFields = z.object({
  profileId: z.string().min(1),
  category: z.string().min(1).max(80).default("General"),
  type: z.enum(RULE_TYPES),
  value: z.string().max(500).regex(/^[^,\r\n]*$/, "规则值不能包含附加参数").default(""),
  noResolve: z.boolean().default(false),
  policyGroup: PolicyGroup,
  mode: z.enum(RULE_MODES).default("PIN"),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).default(0),
  note: z.string().max(500).optional().nullable(),
});

const validFlags = (rule: { type?: ClashRuleType; noResolve?: boolean }) =>
  !rule.noResolve || !rule.type || supportsNoResolve(rule.type);
const invalidFlag = "仅 IP-CIDR、IP-CIDR6 和 GEOIP 支持 no-resolve";
const RuleWithoutProfile = RuleFields.omit({ profileId: true });
export const RuleCreateSchema = RuleFields.refine(validFlags, invalidFlag);
export const RuleUpdateSchema = RuleWithoutProfile.partial().refine(validFlags, invalidFlag);

export const RuleImportSchema = z.object({
  profileId: z.string().min(1),
  text: z.string().min(1).max(100000),
  mode: z.enum(RULE_MODES).default("PIN"),
});

export const RuleDiagnoseSchema = z.object({
  profileId: z.string().min(1),
  rule: RuleWithoutProfile.refine(validFlags, invalidFlag).optional(),
  text: z.string().max(100000).optional(),
});

export const RemoteRulesetCreateSchema = z.object({
  syncIntervalHours: z.number().int().refine(hours => REMOTE_SYNC_HOURS.includes(hours)).default(24),
  name: z.string().min(1).max(100).trim(),
  url: z.string().url().max(2000),
  policyGroup: PolicyGroup,
  category: z.string().min(1).max(80).default("AI"),
  enabled: z.boolean().default(true),
});

export const RemoteRulesetUpdateSchema = RemoteRulesetCreateSchema.partial();

export const LoginSchema = z.object({
  password: z.string().min(1).max(500),
});
