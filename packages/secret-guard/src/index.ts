import type { SecretFinding, TrustTier } from "@babel-harness/contracts";

interface SecretRule {
  id: string;
  label: string;
  severity: "high" | "medium";
  pattern: RegExp;
}

const RULES: readonly SecretRule[] = [
  {
    id: "private-key-pem",
    label: "PEM Private Key",
    severity: "high",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g
  },
  {
    id: "anthropic-key",
    label: "Anthropic API Key",
    severity: "high",
    pattern: /\bsk-ant-(?:api\d{2}|oat\d{2})-[A-Za-z0-9_-]{20,}\b/g
  },
  {
    id: "openai-key",
    label: "OpenAI API Key",
    severity: "high",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{28,}\b/g
  },
  {
    id: "openrouter-key",
    label: "OpenRouter API Key",
    severity: "high",
    pattern: /\bsk-or-v1-[A-Za-z0-9]{32,}\b/g
  },
  {
    id: "github-token",
    label: "GitHub Token",
    severity: "high",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g
  },
  {
    id: "aws-access-key",
    label: "AWS Access Key ID",
    severity: "high",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g
  },
  {
    id: "jwt-token",
    label: "JWT Bearer Token",
    severity: "medium",
    pattern: /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g
  },
  {
    id: "db-connection-string",
    label: "Database Connection String",
    severity: "high",
    pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]{4,}@[^\s]+/gi
  },
  {
    id: "env-secret-assignment",
    label: "Environment Secret Variable",
    severity: "medium",
    pattern: /\b(?:API_KEY|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD|PRIVATE_KEY)\s*=\s*['"]?[A-Za-z0-9_\-/.+=]{12,}['"]?/g
  }
];

function previewMatch(value: string): string {
  if (value.length <= 12) return "***";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

export function scanSecrets(text: string): SecretFinding[] {
  if (!text) return [];
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();

  for (const rule of RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const key = `${rule.id}:${match.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        ruleId: rule.id,
        label: rule.label,
        severity: rule.severity,
        matchPreview: previewMatch(match[0]),
        index: match.index
      });
    }
  }
  return findings.sort((a, b) => a.index - b.index);
}

export function redactSecrets(text: string): { redacted: string; count: number } {
  if (!text) return { redacted: text, count: 0 };
  let count = 0;
  let output = text;
  for (const rule of RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    output = output.replace(regex, () => {
      count += 1;
      return `[REDACTED:${rule.id}]`;
    });
  }
  return { redacted: output, count };
}

export function evaluateSendPolicy(
  text: string,
  trustTier: TrustTier
): {
  allowed: boolean;
  requiresConfirmation: boolean;
  reason: string | null;
  findings: SecretFinding[];
} {
  const findings = scanSecrets(text);
  if (trustTier === "external-low-trust" && findings.length > 0) {
    return {
      allowed: false,
      requiresConfirmation: false,
      reason: "Blocked: low-trust external model does not accept prompts containing detected secrets.",
      findings
    };
  }

  if (findings.length > 0) {
    return {
      allowed: true,
      requiresConfirmation: true,
      reason: `Detected ${findings.length} potential secret(s) in your prompt. Redact before sending.`,
      findings
    };
  }

  return { allowed: true, requiresConfirmation: false, reason: null, findings: [] };
}
