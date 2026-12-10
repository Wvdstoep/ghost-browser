# Security research

This page holds the security parts that were in the main README and in the mobile README.
All tools here are meant for systems you own or are allowed to test.

## 🛡️ Autonomous Security Reconnaissance & Audit Engine

Ghost Browser includes a fully autonomous, production-grade security auditing and reconnaissance suite built directly on top of its live browser runtime. Unlike traditional CLI scanners that blindly flood endpoints with raw HTTP requests, Ghost Browser navigates web apps like a senior security researcher: rendering client-side JavaScript (SPAs), monitoring DOM mutations, evaluating network telemetry, and mathematically proving exploitability without breaking production services.

### 4-Layer Autonomous Audit Workflow

```
[Target URL]
     │
     ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 1: Passive Recon & Asset Discovery                   │
│ • DNS Hygiene (SPF, DMARC, CAA, Wildcard Detection)         │
│ • Subdomain Enumeration via Certificate Transparency (CT)   │
│ • TLS Handshake, Protocol & Cipher Audit                   │
└────────────────────────────┬────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 2: Perimeter & Service Inspection                     │
│ • Non-destructive TCP Banner Grabbing (SSH, Databases, etc) │
│ • Service Daemon & CVE Correlation                         │
│ • HTTP Defensive Headers & WAF Identification               │
└────────────────────────────┬────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 3: Application Logic & DAST Probes                   │
│ • Benign Canary DOM Taint & Safe Reflection Analysis (XSS)  │
│ • Broken Access Control & BOLA/IDOR Matrix Auditing         │
│ • Statistical Timing-Differential SQLi Probing              │
│ • Polyglot Server-Side Template Injection (SSTI)           │
│ • Sensitive Path & Configuration Discovery (SPA-Aware)      │
└────────────────────────────┬────────────────────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────┐
│ Layer 4: Turnkey Remediation & Dual-Scorecard Reporting    │
│ • Dual Scorecard: Posture Hardening vs Active Exploitation  │
│ • Reproducible curl PoC commands for every finding          │
│ • Pull-Request Ready Code Diffs for Instant Remediation     │
│ • Compliance Mapping (SOC 2 Type II, ISO 27001, PCI-DSS)   │
└─────────────────────────────────────────────────────────────┘
```

### Key Capabilities

- **SPA-Aware Reconnaissance**: Modern web applications render content client-side via React, Vue, or Next.js. Ghost Browser captures DOM events, extracts dynamically loaded backend routes (`/api/*`, `/v1/*`), and discriminates real files from SPA soft-404 redirects.
- **Zero-False-Positive Canary Reflection**: Tests user input reflection in DOM sinks (`innerHTML`, `outerHTML`, `document.write`) using safe, unique mathematical boundaries (`__gbcanary_...`) to definitively prove whether user inputs are sanitized or vulnerable to cross-site scripting (CWE-79).
- **Wildcard DNS & Subdomain Isolation**: Automatically detects wildcard DNS records (`*.domain.com`) to prevent dictionary hallucinations. Subdomain discovery intersects with live Certificate Transparency (crt.sh) logs and TLS Subject Alternative Names (SANs) for 100% verified asset enumeration.
- **Dual-Scorecard Architecture**:
  - **Infrastructure & Defensive Posture**: Evaluates defense-in-depth gaps (missing CSP, HSTS, XFO, DMARC). These are clearly labeled as hardening recommendations — never conflated with critical exploits.
  - **Application Logic & Exploitability**: Evaluates verified vulnerabilities (BOLA/IDOR, SQLi, SSRF, RCE, broken auth). When no active exploits succeed, targets achieve a **100/100 Grade A+ (Clean)** rating.
- **Turnkey Remediation**: Every single advisory automatically generates an exact, non-destructive `curl` reproduction command and a ready-to-merge configuration or middleware code patch.

---

## 🏔️ The AppSec & Red Team Iceberg

Ghost Browser is designed to bridge the gap between simple vulnerability scanners and elite red team operations. Below is our security architecture iceberg — displaying what is already fully implemented, battle-tested, and validated, alongside the open-source frontier we are actively building with the community.

```
                      THE APPSEC & RED TEAM ICEBERG
                      
                                    ▲
                                   / \
                                  /   \    [WHAT WE HAVE IMPLEMENTED & VALIDATED]
                                 /     \
                                /   •   \  • Autonomous Perimeter, DNS & Wildcard Isolation (gb_recon)
                               /    •    \ • Subdomain Discovery via CT Logs & TLS SANs (crt.sh)
                              /     •     \• Burp-Style HTTP Verb, CORS & Header Tampering
                             /      •      \• Semantic SPA Route & Dynamic API Discovery
                            /       •       \• Zero-False-Positive Canary DOM Taint & XSS Proof
                           /        •        \• Unauthenticated Mutation & BOLA/IDOR Matrix (authMatrix)
                          /         •         \• Dual-Session Cross-Tenant Privilege Escalation
                         /          •          \• JWT Hygiene, Exp Claims & Algorithm Confusion
                        /           •           \• JWT Key Confusion (RSA to HMAC HS256 Downgrade)
                       /            •            \• RFC 6585 Throttling, Concurrency & TOCTOU Race Testing
                      /             •             \• GraphQL Introspection, Depth & Batching DoS Probes
                     /              •              \• OAST Ephemeral Canary Blind SSRF & Callbacks
                    /               •               \• Cloud Metadata SSRF & Token Traversal (IMDSv2/K8s)
                   /                •                \• Statistical Timing-Differential SQLi (sqliTiming)
                  /                 •                 \• Multi-Step Second-Order Stored Injection
                 /                  •                  \• Polyglot Server-Side Template Injection (SSTI)
                /                   •                   \• Client-Side Prototype Pollution & Gadgets
               /                    •                    \• HTTP Request Smuggling & Cache Poisoning
              /                     •                     \• Cross-Site WebSocket Hijacking (CSWSH)
             /                      •                      \• OAuth 2.0 PKCE & Redirect Boundary Auditing
            /                       •                       \• Business Logic & Price Tampering (businessLogicAuditor)
           /                        •                        \• Subdomain Takeover & Dangling Cloud Buckets
          /                         •                         \• Non-Destructive 3-Pillar CVE Verification
         /                          •                          \• Deep Inter-File AST Symbol Resolution
        /                           •                           \• Photographic Visual Proof (gb_capture_proof)
       /                            •                            \• SOC 2 / ISO 27001 Compliance Auto-Mapping
~~~~~~/~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ (Waterline)
      /                                                           \
     /                 [WHAT'S BELOW THE SURFACE]                  \  ◄── THE NEXT-GEN FRONTIER
    /                                                               \     (CONTRIBUTIONS WELCOME!)
   /  [ ] 1. Stateful WebSocket Binary Frame Fuzzing (CWE-1385)       \
  /   [x] 2. Business Logic Pricing, Cart & Currency Race Tampering     \ (COMPLETED & VALIDATED!)
 /    [ ] 3. AI Agent Prompt Injection & Tool Jailbreaks (OWASP LLM01)   \
/     [ ] 4. WebAuthn, FIDO2 & Passkey Attestation Bypass Probes          \
\     [ ] 5. SAML 2.0 XML Signature Wrapping (XSW) & Entity Expansion     /
 \    [ ] 6. eBPF-Powered Kernel-Level Network & Memory Taint Tracing     /
  \   [ ] 7. Mobile App Deep Link & Intent Scheme Injection Fuzzing      /
   \  [ ] 8. Dynamic Multi-Step WAF Bypass & Obfuscation Mutation        /
    \ [ ] 9. GraphQL WebSocket Subscription Injection & Stream DoS       /
     \[ ] 10. HTTP/2 & gRPC Multiplexing Desync & Stream Reset Flooding /
      \________________________________________________________________/
```

### 🚢 Above the Surface: Validated & Live in Ghost Browser

The top of the iceberg represents our core autonomous DAST and perimeter suite, running with zero dependencies and production-safe guards:

| Category | Validated Capability | Core Engine / Module |
|---|---|---|
| **Perimeter & DNS** | Wildcard DNS isolation, SPF/DMARC/CAA hygiene, CT-log subdomain harvesting | `perimeter.js`, `subdomainDiscovery.js` |
| **Transport & SSL** | TLS cipher suites, SNI routing, SAN discovery, expiration tracking | `tlsAuditor.js` |
| **HTTP Hardening** | Verb tampering (TRACE/OPTIONS), CORS misconfig, Host/X-Forwarded poisoning | `headersAuditor.js` |
| **Service Discovery** | Non-destructive TCP banner grabbing (SSH, MySQL, Redis, DirectAdmin) | `bannerGrabber.js` |
| **Client-Side SPA** | SPA route harvesting, dynamic `/api/*` extraction, React/Vue soft-404 detection | `semanticRouter.js`, `endpointHarvester.js` |
| **XSS & DOM Taint** | Safe mathematical delimiter canaries (`__gbcanary_...`) with zero false positives | `canaryAuditor.js`, `domAuditor.js` |
| **Access Control** | Unauthenticated mutation auditing, BOLA/IDOR permission boundary matrix | `authMatrixAuditor.js`, `dualSessionAuditor.js` |
| **Business Logic** | Negative quantity underflow, client-controlled price tampering, coupon race stacking | `businessLogicAuditor.js` |
| **Authentication** | JWT expiration, algorithm confusion (`none`), RSA $\to$ HMAC HS256 key downgrade | `jwtAuditor.js`, `jwtKeyConfusionAuditor.js` |
| **OAuth & Identity** | OAuth 2.0 PKCE downgrade, open redirect URI boundaries, state tampering | `oauthPkceAuditor.js` |
| **Server-Side Probes** | Statistical timing-differential SQLi, multi-step second-order stored injection | `sqliTimingAuditor.js`, `secondOrderAuditor.js` |
| **Template & Logic** | Polyglot SSTI (Jinja/Twig/Smarty), Client-side prototype pollution gadgets | `polyglotSstiAuditor.js`, `prototypeGadgetAuditor.js` |
| **SSRF & Callbacks** | Out-Of-Band (OAST) callbacks, Cloud Metadata traversal (IMDSv2, K8s, GCP) | `oastAuditor.js`, `cloudMetadataAuditor.js` |
| **Protocols & Cache** | HTTP Request Smuggling (CL.TE/TE.CL), Web Cache Deception, CSWSH Hijacking | `httpSmugglingAuditor.js`, `webCacheAuditor.js`, `cswshAuditor.js` |
| **API & Cloud** | GraphQL batching DoS / introspection, OpenAPI contract schema fuzzing | `graphqlAuditor.js`, `openapiFuzzer.js`, `subdomainTakeoverAuditor.js` |
| **Proof & Compliance** | Photographic visual proof capture, SOC 2 Type II & ISO 27001 mapping | `visualProof.js`, `complianceMapper.js` |

---

### 🌊 Below the Surface: The Open Security Research Frontier

Ghost Browser is designed as an open-source **force multiplier for red teamers, penetration testers, bug bounty hunters, and AppSec engineers**. 

Every offensive practitioner knows the frustration of spending 20 hours clicking buttons, enumerating subdomains, and writing repetitive boilerplate reports. Ghost Browser automates the repetitive reconnaissance and perimeter grind so researchers can focus their creative expertise on high-impact, complex logic flaws and earn higher bug bounties.

We invite security researchers, tool authors, and community contributors to collaborate on these next-generation research frontiers:

1. **Stateful WebSocket Binary Frame Fuzzing (`CWE-1385`)**:
   - *Goal:* Mutate real-time binary payloads (Protobuf, MessagePack, custom framing) across active WebSocket sessions.
2. **AI Agent Prompt Injection & Tool Jailbreaks (`OWASP LLM01 / LLM02`)**:
   - *Goal:* Test AI-driven user interfaces for indirect prompt injection, tool calling privilege escalation, and system prompt leakage.
3. **WebAuthn, FIDO2 & Passkey Attestation Bypass**:
   - *Goal:* Audit WebAuthn registration and authentication flows for missing origin checks, challenge reuse, or RP ID spoofing.
4. **SAML 2.0 XML Signature Wrapping (`XSW`)**:
   - *Goal:* Probing enterprise SSO portals for XML entity expansion and assertion signature wrapping vulnerabilities.
5. **eBPF-Powered Kernel-Level Network & Memory Taint Tracing**:
   - *Goal:* Deep container inspection to monitor kernel syscalls and memory taint tracking during local containerized target runs.
6. **Mobile App Deep Link & Intent Scheme Injection**:
   - *Goal:* Audit custom URL schemes (`myapp://...`) and Android App Links / Universal Links for parameter injection and account takeover.
7. **Dynamic Multi-Step WAF Bypass & Payload Mutation**:
   - *Goal:* Genetic algorithm-based payload mutation to systematically evade Cloudflare, AWS WAF, and ModSecurity rule sets.
8. **GraphQL WebSocket Subscription Stream Injection**:
   - *Goal:* Test persistent GraphQL subscriptions for resource exhaustion and unauthenticated event eavesdropping.
9. **HTTP/2 & gRPC Multiplexing Desynchronization**:
   - *Goal:* Rapid-reset stream flooding (CVE-2023-44487 style) and gRPC header desync detection.
10. **Client-Side Storage & Token Cryptographic Tampering**:
    - *Goal:* Automated entropy analysis and session replay validation across encrypted IndexedDB and Web Crypto API stores.

---

### 🤝 How to Collaborate & Contribute

Whether you're an AppSec engineer, red team operator, bug bounty hunter, or open-source developer:
1. **Explore the Iceberg**: Check out our research frontiers above or propose new ideas in [GitHub Issues](https://github.com/Wvdstoep/ghost-browser/issues).
2. **Follow the Non-Destructive Design Pattern**: All security tools in Ghost Browser must be non-destructive, safe for production environments, and emit reproducible `curl` PoCs and patch recommendations.
3. **Submit a Pull Request**: Check out `src/recon/` for examples of existing modules and unit test conventions.

## On the phone: range scan, evidence inbox and responsible disclosure

After installing v0.76, the evidence action reads **Find domain & research**. If it still reads **Run cluster recon in Security Apps**, Android is running an earlier APK. Installing an APK signed with a different debug key may require replacing the app; back up local app data before uninstalling.

The range-scan home-screen widget shows the saved CIDR, progress, match count and recent hosts; Start, Resume, Pause, Stop and Setup control the existing foreground scan service.

Widgets cannot take normal CIDR or port text input. Setup opens the existing range-discovery screen for that input. Start reuses the last saved plan only when its scope and ports remain valid; a removed public preset must be configured again.

Scan history opens as a compact results navigator. The overview shows result counts, open ports, web responses or findings, and scopes. Search by host, port, title, or finding; narrow by scope and result type; move through 20 results per page; tap one row to inspect its evidence in a focused sheet. The same layout serves range discoveries, on-device scans, and local watcher results.

Range discovery also has a two-screen protection workflow: configure the scan, then review a searchable evidence inbox. Each observed host can be marked reviewed or dismissed; review state persists across scan runs. A reviewed record can open an editable responsible-disclosure email draft in the phone's email app. Ghost Browser never sends the email itself.

When web identification is enabled, the phone requests `/` on an open web port and saves HTTP status, server headers, and page title. For HTTPS hosts it also checks that host's `/.well-known/security.txt` for a vulnerability-reporting email. A suggested contact appears only when HTTPS certificate and hostname validation succeeds, the file is current, and any Canonical field matches the fetched URL. No redirects are followed. Most IP-hosted sites have domain-only certificates, so manual contact entry remains available.

The web-identification switch is off by default and applies only to the selected /24–/32 range. It does not run every recon starter prompt or assert a vulnerability. Results stay on the phone unless cluster sharing is separately enabled. The draft requires an explicit review action and a valid recipient; no bulk contact harvesting or automatic email sending occurs.

The scan service does not generate an Internet-wide address sequence or bundle third-party networks as presets. If Android ends the service, reopening Range discovery marks the stale run paused; tap Resume to continue. Connection-rate settings count TCP attempts, so a host checked on several ports consumes several attempts.
