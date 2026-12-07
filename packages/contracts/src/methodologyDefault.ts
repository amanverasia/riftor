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

  // Business Logic — value, money and entitlement
  { category: "Business Logic", name: "Price manipulation" },
  { category: "Business Logic", name: "Currency / unit confusion" },
  { category: "Business Logic", name: "Negative quantity or amount" },
  { category: "Business Logic", name: "Rounding / precision abuse" },
  { category: "Business Logic", name: "Discount stacking" },
  { category: "Business Logic", name: "Coupon/promo code abuse" },
  { category: "Business Logic", name: "Refund and chargeback abuse" },
  { category: "Business Logic", name: "Payment flow manipulation" },
  { category: "Business Logic", name: "Payment status confusion (pending->paid)" },
  { category: "Business Logic", name: "Trial / subscription abuse" },
  { category: "Business Logic", name: "Plan downgrade / upgrade proration abuse" },
  { category: "Business Logic", name: "Credit / wallet balance manipulation" },
  { category: "Business Logic", name: "Loyalty points or rewards abuse" },
  { category: "Business Logic", name: "Gift card / voucher enumeration" },

  // Business Logic — workflow and state
  { category: "Business Logic", name: "Feature abuse / workflow bypass" },
  { category: "Business Logic", name: "Step skipping in multi-step flows" },
  { category: "Business Logic", name: "Out-of-order request replay" },
  { category: "Business Logic", name: "State machine bypass" },
  { category: "Business Logic", name: "Replay of one-time actions" },
  { category: "Business Logic", name: "Idempotency key abuse" },
  { category: "Business Logic", name: "Approval / verification bypass" },
  { category: "Business Logic", name: "Self-approval or self-assignment" },
  { category: "Business Logic", name: "Limit bypass (quota, seats, storage)" },
  { category: "Business Logic", name: "Rate-limit bypass via headers or parallel requests" },
  { category: "Business Logic", name: "Time-of-check to time-of-use (TOCTOU)" },

  // Business Logic — tenancy, identity and access model
  { category: "Business Logic", name: "Signup/invite abuse" },
  { category: "Business Logic", name: "Invite acceptance for another tenant" },
  { category: "Business Logic", name: "Team / organisation membership escalation" },
  { category: "Business Logic", name: "Cross-tenant data leakage" },
  { category: "Business Logic", name: "Email change without re-verification" },
  { category: "Business Logic", name: "Account merge / transfer abuse" },
  { category: "Business Logic", name: "Sub-account or child-user privilege inheritance" },
  { category: "Business Logic", name: "Deleted or suspended account resurrection" },
  { category: "Business Logic", name: "Role change race conditions" },
  { category: "Business Logic", name: "Ownership transfer without acceptance" },
  { category: "Business Logic", name: "Tenant identifier tampering in shared endpoints" },

  // Business Logic — abuse, fraud and content
  { category: "Business Logic", name: "Referral / affiliate self-abuse" },
  { category: "Business Logic", name: "Unlimited trial via disposable identity" },
  { category: "Business Logic", name: "Notification / SMS / email flooding" },
  { category: "Business Logic", name: "Spam or content injection through trusted workflows" },
  { category: "Business Logic", name: "KYC / verification bypass" },
  { category: "Business Logic", name: "Geographic or age restriction bypass" },
  { category: "Business Logic", name: "Feature flag / entitlement tampering" },
  { category: "Business Logic", name: "Export or bulk-download abuse" },
  { category: "Business Logic", name: "Search or report scraping (enumeration at scale)" },
  { category: "Business Logic", name: "Data retention / deletion bypass" },

  // Session Management
  { category: "Session Management", name: "Session fixation" },
  { category: "Session Management", name: "Session timeout and idle expiry" },
  { category: "Session Management", name: "Logout invalidation (server-side)" },
  { category: "Session Management", name: "Concurrent session policy" },
  { category: "Session Management", name: "Remember-me token strength" },
  { category: "Session Management", name: "Cross-subdomain cookie scope" },
  { category: "Session Management", name: "Token leakage via URL or referrer" },

  // Cryptography
  { category: "Cryptography", name: "Weak TLS configuration (protocols, ciphers)" },
  { category: "Cryptography", name: "Certificate validity and chain" },
  { category: "Cryptography", name: "Hashing algorithm strength (password storage)" },
  { category: "Cryptography", name: "Hardcoded secrets in client bundles" },
  { category: "Cryptography", name: "Predictable tokens or identifiers" },
  { category: "Cryptography", name: "Encryption at rest of sensitive fields" },

  // File Handling
  { category: "File Handling", name: "Upload content-type bypass" },
  { category: "File Handling", name: "Upload extension bypass" },
  { category: "File Handling", name: "Uploaded file served from same origin" },
  { category: "File Handling", name: "Archive extraction path traversal (zip slip)" },
  { category: "File Handling", name: "Metadata / EXIF disclosure" },
  { category: "File Handling", name: "Unrestricted file download (export) access" },

  // Cloud & Infrastructure
  { category: "Cloud & Infrastructure", name: "Cloud metadata exposure (IMDS)" },
  { category: "Cloud & Infrastructure", name: "Public storage bucket enumeration" },
  { category: "Cloud & Infrastructure", name: "Exposed admin / management interfaces" },
  { category: "Cloud & Infrastructure", name: "Default service configuration" },
  { category: "Cloud & Infrastructure", name: "Container / orchestrator API exposure" },

  // Privacy & Compliance
  { category: "Privacy & Compliance", name: "Personal data in logs or error responses" },
  { category: "Privacy & Compliance", name: "Data export completeness and access control" },
  { category: "Privacy & Compliance", name: "Third-party analytics data leakage" },
  { category: "Privacy & Compliance", name: "Consent and tracking bypass" },

  // Reporting
  { category: "Reporting", name: "Reproduction steps verified from a clean session" },
  { category: "Reporting", name: "Impact statement with measured evidence" },
  { category: "Reporting", name: "Evidence chain verification" },
  { category: "Reporting", name: "Remediation guidance reviewed" },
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
