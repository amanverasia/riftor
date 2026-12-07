export interface DefaultMethodologyTemplate {
  category: string;
  name: string;
}

export const DEFAULT_METHODOLOGY_ITEMS: ReadonlyArray<DefaultMethodologyTemplate> = [
  // Reconnaissance
  { category: "Reconnaissance", name: "Subdomain enumeration" },
  { category: "Reconnaissance", name: "Port scanning" },
  { category: "Reconnaissance", name: "Technology fingerprinting" },
  { category: "Reconnaissance", name: "Directory/file discovery" },
  { category: "Reconnaissance", name: "JavaScript file analysis" },
  { category: "Reconnaissance", name: "Wayback Machine / archive recon" },
  { category: "Reconnaissance", name: "DNS enumeration (records, zone transfer)" },
  { category: "Reconnaissance", name: "SSL/TLS analysis" },
  { category: "Reconnaissance", name: "WHOIS / ASN lookup" },
  { category: "Reconnaissance", name: "Google dorking" },
  { category: "Reconnaissance", name: "GitHub/source code leak search" },

  // Authentication
  { category: "Authentication", name: "Default credentials" },
  { category: "Authentication", name: "Brute force / credential stuffing" },
  { category: "Authentication", name: "Password reset flow" },
  { category: "Authentication", name: "Account lockout testing" },
  { category: "Authentication", name: "Multi-factor auth bypass" },
  { category: "Authentication", name: "Session token analysis" },
  { category: "Authentication", name: "OAuth/SSO misconfiguration" },
  { category: "Authentication", name: "JWT vulnerabilities" },
  { category: "Authentication", name: "Registration flow abuse" },

  // Authorization
  { category: "Authorization", name: "IDOR (horizontal privilege escalation)" },
  { category: "Authorization", name: "Vertical privilege escalation" },
  { category: "Authorization", name: "Missing function-level access control" },
  { category: "Authorization", name: "API endpoint authorization" },
  { category: "Authorization", name: "Admin panel access" },
  { category: "Authorization", name: "GraphQL authorization" },

  // Injection
  { category: "Injection", name: "SQL injection" },
  { category: "Injection", name: "Cross-site scripting (XSS)" },
  { category: "Injection", name: "Server-side template injection (SSTI)" },
  { category: "Injection", name: "Command injection" },
  { category: "Injection", name: "XML external entity (XXE)" },
  { category: "Injection", name: "LDAP injection" },
  { category: "Injection", name: "Header injection / CRLF" },
  { category: "Injection", name: "NoSQL injection" },

  // Client-Side
  { category: "Client-Side", name: "CSRF" },
  { category: "Client-Side", name: "Clickjacking" },
  { category: "Client-Side", name: "DOM-based XSS" },
  { category: "Client-Side", name: "DOM source/sink audit" },
  { category: "Client-Side", name: "Postmessage vulnerabilities" },
  { category: "Client-Side", name: "CORS misconfiguration" },
  { category: "Client-Side", name: "WebSocket security" },

  // Server-Side
  { category: "Server-Side", name: "SSRF" },
  { category: "Server-Side", name: "Path traversal / LFI" },
  { category: "Server-Side", name: "Remote file inclusion" },
  { category: "Server-Side", name: "File upload vulnerabilities" },
  { category: "Server-Side", name: "Insecure deserialization" },
  { category: "Server-Side", name: "Race conditions" },
  { category: "Server-Side", name: "Open redirect" },
  { category: "Server-Side", name: "HTTP request smuggling" },

  // Configuration
  { category: "Configuration", name: "Security headers review" },
  { category: "Configuration", name: "Cookie flags (Secure, HttpOnly, SameSite)" },
  { category: "Configuration", name: "HTTPS enforcement / mixed content" },
  { category: "Configuration", name: "Information disclosure (stack traces, debug)" },
  { category: "Configuration", name: "Sensitive data in responses" },
  { category: "Configuration", name: "Rate limiting / DoS resilience" },
  { category: "Configuration", name: "Error handling / verbose errors" },
  { category: "Configuration", name: "Subdomain takeover" },

  // API Security
  { category: "API Security", name: "API endpoint enumeration" },
  { category: "API Security", name: "Mass assignment / parameter tampering" },
  { category: "API Security", name: "Rate limiting on API" },
  { category: "API Security", name: "API versioning issues" },
  { category: "API Security", name: "GraphQL introspection / batching" },
  { category: "API Security", name: "Excessive data exposure" },

  // Business Logic
  { category: "Business Logic", name: "Price manipulation" },
  { category: "Business Logic", name: "Coupon/promo code abuse" },
  { category: "Business Logic", name: "Feature abuse / workflow bypass" },
  { category: "Business Logic", name: "Payment flow manipulation" },
  { category: "Business Logic", name: "Signup/invite abuse" },
];

export const RECON_TASK_CHECKS: Record<string, string[]> = {
  subdomains: ["Subdomain enumeration"],
  ports: ["Port scanning"],
  ports_full: ["Port scanning"],
  tech: ["Technology fingerprinting"],
  dirs: ["Directory/file discovery"],
  js_files: ["JavaScript file analysis"],
  domain: ["DOM-based XSS"],
  postmessage: ["Postmessage vulnerabilities"],
  params: ["API endpoint enumeration"],
  wayback: ["Wayback Machine / archive recon"],
  dns: ["DNS enumeration"],
  ssl: ["SSL/TLS analysis"],
  whois: ["WHOIS / ASN lookup"],
  shodan: ["WHOIS / ASN lookup"],
  github_dorks: ["GitHub/source code leak search"],
  nuclei: ["Security headers review"],
  headers: ["Security headers review"],
};
