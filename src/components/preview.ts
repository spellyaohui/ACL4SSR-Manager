export function matchDomainRules(domain: string, rules: string[]) {
  const host = domain.trim().toLowerCase().replace(/\.$/, "");
  const matches: number[] = [];
  if (!host) return matches;
  rules.forEach((line, index) => {
    const [type, raw] = line.split(",", 2);
    const value = raw?.trim().toLowerCase();
    if (!value) return;
    switch (type.trim().toUpperCase()) {
      case "DOMAIN":
        if (host === value) matches.push(index);
        break;
      case "DOMAIN-SUFFIX":
        if (host === value || host.endsWith(`.${value}`)) matches.push(index);
        break;
      case "DOMAIN-KEYWORD":
        if (host.includes(value)) matches.push(index);
        break;
      case "FINAL":
      case "MATCH":
        matches.push(index);
    }
  });
  return matches;
}
