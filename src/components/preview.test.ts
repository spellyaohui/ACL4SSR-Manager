import { describe, expect, it } from "vitest";

import { matchDomainRules } from "./preview";

describe("最终 Clash 规则的本地域名查询", () => {
  const rules = [
    "PROCESS-NAME,app,DIRECT",
    "DOMAIN-KEYWORD,google,美国节点",
    "DOMAIN,clientservices.googleapis.com,Ai平台",
    "DOMAIN-SUFFIX,Googleapis.com,谷歌",
    "IP-CIDR,192.0.2.0/24,DIRECT,no-resolve",
    "MATCH,默认",
  ];

  it("保留实际顺序及原始索引，不把后面的精确规则提到关键词前", () => {
    expect(matchDomainRules(" ClientServices.Googleapis.com. ", rules)).toEqual([1, 2, 3, 5]);
  });

  it("精确域名不匹配子域名，后缀须按标签边界匹配", () => {
    expect(matchDomainRules("sub.clientservices.googleapis.com", rules)).toEqual([1, 3, 5]);
    expect(matchDomainRules("googleapis.com", rules)).toEqual([1, 3, 5]);
    expect(matchDomainRules("notgoogleapis.com", rules)).toEqual([1, 5]);
  });

  it("查找前 100 条之后的规则，空查询不显示兜底", () => {
    const full = [...Array(100).fill("GEOIP,CN,DIRECT"), "DOMAIN,example.org,DIRECT", "FINAL,默认"];
    expect(matchDomainRules("example.org", full)).toEqual([100, 101]);
    expect(matchDomainRules(" ", full)).toEqual([]);
  });
});
