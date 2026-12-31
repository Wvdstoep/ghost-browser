package engineer.myapp.gb.shared

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.*
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/**
 * THE CHAT — one agent for everything. No modes, no slash commands: the owner writes, the agent inside
 * Ghost Browser decides what the request needs (read a watcher's results, run one, browse, build, fix)
 * and answers. What the screen shows, in order of importance: the answer (markdown, rendered), the
 * doors it opens (cards), and — folded — how it got there (the steps). While a turn runs the owner
 * sees what it is doing right now, can add a word, or stop it.
 */
class AssistantUi {
    val selectedAgent = mutableStateOf("browser") // "browser" | "recon"
    val pendingImport = mutableStateOf<ManagedAppTarget?>(null)
    val chat = mutableStateOf<AssistantChatView?>(null)
    val chats = mutableStateOf<List<ChatSummary>>(emptyList())
    val error = mutableStateOf("")            // last transport error, shown once under the timeline
    val connected = mutableStateOf(false)     // a cluster is configured and answering
    val model = mutableStateOf("")            // the model the agent runs on (for the header)
    /** The model on this device that answers instead (its name), "" = none. It needs no Ghost Browser connection. */
    val onDevice = mutableStateOf("")
    fun canAnswer() = connected.value || onDevice.value.isNotBlank() || selectedAgent.value == "recon"
    /** Platform decoder for a step's inlined picture (data: url → bitmap); null = cannot show pictures. */
    var decodeImage: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)? = null
    /** THE BACKDROP: the browser the agent works in, live behind the chat while a turn runs; the last
     *  frame stays (darker) when it is done. Decoded by the platform on every poll. */
    val backdrop = mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null)
    val backdropProfile = mutableStateOf("")
}

/** Platform hooks the timeline calls without threading them through every composable. */
object AssistantHooks {
    /** Save a picture (data: url) to the device under this name; null = no saving on this platform. */
    var saveImage: ((dataUrl: String, name: String) -> Unit)? = null
    /** Save a captured FILE (any kind) to the device: the platform fetches the file's saveUrl (base64) from Ghost Browser. */
    var saveFile: ((downloadUrl: String, name: String) -> Unit)? = null
    /** Files already saved this session (download urls), so a file you asked for is saved once, by itself. */
    val autoSaved: MutableSet<String> = mutableSetOf()
    /** Play a captured audio/video file (audio inline on the phone, video/desktop through the system player). Calling it again for the file that is playing stops it. */
    var playMedia: ((downloadUrl: String, name: String, mime: String) -> Unit)? = null
    /** The download url of the file playing right now (audio), or null. */
    val playing = mutableStateOf<String?>(null)
    /** Ask the agent something from elsewhere in the app (a lead row's "draft the offer"): opens the chat and sends it. */
    var ask: ((text: String) -> Unit)? = null
    /** Persistent storage for living App Map so completed audit runs survive app restarts */
    var getAppMapJson: ((domain: String) -> String?)? = null
    var saveAppMapJson: ((domain: String, data: String) -> Unit)? = null
    /** What the server kept for this target (appMapSheet.js lines); null when it cannot be reached. Called off the UI thread's back: answer through done. */
    var loadAppMap: ((target: String, done: (String?) -> Unit) -> Unit)? = null
    /** Persistent storage for selected target App URL so the active selection stays across app restarts */
    var getSelectedTargetUrl: (() -> String?)? = null
    var saveSelectedTargetUrl: ((url: String) -> Unit)? = null
    /** Persistent storage for managed apps list */
    var getManagedAppsJson: (() -> String?)? = null
    var saveManagedAppsJson: ((data: String) -> Unit)? = null
    /** Return all cluster & device profiles available to the user */
    var getAvailableProfiles: (() -> List<String>)? = null
    /** Open the target in the AUDIT SESSION PROFILE's browser so the owner signs in with a test account; the login copies to the cluster, so a later recon can run SIGNED IN. The profile is the App Map's selected one (not a parallel profile). */
    var signInForAuthedRecon: ((target: String, profile: String) -> Unit)? = null
    /** Run the whole recon SIGNED IN, reusing the login in the given audit session profile. */
    var runAuthedRecon: ((target: String, profile: String) -> Unit)? = null
    /** The target whose audit profile the owner has signed a test account into, so the App Map can offer "Run authenticated checks"; null = none armed. */
    val authedArmedTarget = mutableStateOf<String?>(null)
    /** The exact profile the sign-in opened (auto-created if needed), so the recon runs on that same profile. */
    val authedArmedProfile = mutableStateOf<String?>(null)
}

class AssistantActions(
    val onSend: (String) -> Unit,
    val onNew: () -> Unit,
    val onOpen: (String) -> Unit,
    val onDelete: (String) -> Unit,
    val onStop: () -> Unit,
    val onCard: (AssistantCard) -> Unit,
    val onRefreshChats: () -> Unit,
    val onSettings: () -> Unit,
    val onClose: () -> Unit,
    val onOpenUrl: (String) -> Unit,
    val onConnect: () -> Unit,
    val onNewWithAgent: ((String) -> Unit)? = null,
    val onViewRangeEvidence: ((Long) -> Unit)? = null,
)

data class StarterPrompt(val title: String, val subtitle: String, val prompt: String)

val RECON_PROMPT_CHIPS = listOf(
    StarterPrompt(
        title = "🕷️ Enterprise Deep Headless Spidering & Topology",
        subtitle = "Multi-page BFS crawl, Next.js/Remix/Vue SPA routing, XHR/Fetch network intercept & parameter mapping",
        prompt = "Execute Enterprise Deep Spidering & Attack Surface Mapping on https://target-domain.com using gb_pipeline_deep_spider. Systematically crawls all client-side pages with Playwright, intercepts runtime XHR/Fetch network API traffic, catalogs all forms and injection parameters, maps full SPA routing topology, and probes sensitive schema endpoints."
    ),
    // ── MASTER ORCHESTRATOR SUITES ──
    StarterPrompt(
        title = "💰 Business Logic & Pricing Tampering (CWE-840)",
        subtitle = "Negative quantities, price parameter tampering, coupon race conditions & currency confusion",
        prompt = "Perform an autonomous Business Logic, Pricing & State Tampering audit on https://target-domain.com using gb_audit_business_logic. Systematically probes shopping cart, checkout, subscription, and promo endpoints for critical financial logic flaws: 1. Negative quantity arithmetic underflow (CWE-1284), 2. Client-controlled price and total amount tampering (CWE-602), 3. High-concurrency coupon and discount stacking race conditions (CWE-362), and 4. Zero-decimal currency discrepancy confusion (CWE-682). Output exact reproducible curl PoCs and turnkey server-side validation patches."
    ),
    StarterPrompt(
        title = "🛡️ 6-Point State-of-the-Art Recon Suite",
        subtitle = "Passive CT Subdomains, CMS & Tech Fingerprint, Sensitive Paths, Service Banners & CVEs, Visual Proof & TLS Health",
        prompt = "Perform a state-of-the-art 6-point defensive reconnaissance and AppSec audit on https://target-domain.com. Systematically execute all 6 advanced recon engines: 1. Passive Subdomain & Certificate Transparency Enumeration (gb_audit_subdomains), 2. CMS & Technology Stack Deep Fingerprinting (gb_audit_tech_stack), 3. Sensitive Paths, Config Leaks & RFC 9116 security.txt (gb_audit_sensitive_paths), 4. Service Version Banner Grabbing & Official CVE Correlation (gb_audit_service_banners), 5. Automated Visual Proof for Exposed Portals (gb_capture_proof), 6. TLS/SSL Cipher & Protocol Health Deep-Dive (gb_audit_tls_health). Connect observations across layers, follow the Red Team Ladder of Research, and output an executive dual-scorecard report."
    ),
    StarterPrompt(
        title = "🌐 Passive Subdomain & CT Logs (CWE-200)",
        subtitle = "Query crt.sh Certificate Transparency, TLS SANs & active DNS A/AAAA resolution",
        prompt = "Enumerate subdomains and historical certificates on https://target-domain.com using gb_audit_subdomains. Queries crt.sh Certificate Transparency logs, extracts live TLS Subject Alternative Names (SANs), actively resolves DNS A/AAAA records for discovered subdomains, and detects wildcard DNS configurations."
    ),
    StarterPrompt(
        title = "🧩 CMS & Tech Stack Deep Fingerprint",
        subtitle = "Identify WordPress/LiteSpeed/Next.js, probe /wp-json users & xmlrpc.php",
        prompt = "Deeply fingerprint the CMS, hosting stack, and web framework on https://target-domain.com using gb_audit_tech_stack. Identifies web servers (LiteSpeed, Nginx, Apache), checks for WordPress REST API user enumeration (/wp-json/wp/v2/users), tests XML-RPC multicall abuse (/xmlrpc.php), and audits admin login access."
    ),
    StarterPrompt(
        title = "📂 Sensitive Paths & RFC 9116 Security.txt",
        subtitle = "Probe security.txt, robots.txt, /.git/HEAD, /.env & phpinfo.php with SPA validation",
        prompt = "Audit sensitive paths and configuration leaks on https://target-domain.com using gb_audit_sensitive_paths. Probes RFC 9116 security.txt, robots.txt, sitemap.xml, exposed .git/HEAD, leaked .env files, and phpinfo.php configuration disclosures with strict false-positive validation against custom SPA 404 pages."
    ),
    StarterPrompt(
        title = "🔍 Service Banners & CVE Correlation (CWE-306)",
        subtitle = "Probe FTP 21 SYST, SSH 22, DirectAdmin 2222, MySQL 3306 & NVD CVE correlation",
        prompt = "Interrogate open port daemon banners and correlate known CVEs on https://target-domain.com using gb_audit_service_banners. Connects directly to open ports (FTP 21 SYST, SSH 22, DirectAdmin 2222, MySQL/MariaDB 3306 handshake) to extract exact service daemon versions and correlates them against official NVD/MITRE CVE registries."
    ),
    StarterPrompt(
        title = "📸 Automated Visual Proof for Portals (CWE-284)",
        subtitle = "Capture headless browser screenshot of exposed login & admin interfaces",
        prompt = "Capture automated photographic screenshot proof of exposed portals on https://target-domain.com using gb_capture_proof. Navigates headless browser to exposed administrative web services (DirectAdmin on port 2222, /wp-login.php, cPanel on port 2083) and captures irrefutable photographic screenshot proof embedded directly into the security deliverable."
    ),
    StarterPrompt(
        title = "🔒 TLS/SSL Cipher & Protocol Health (CWE-326)",
        subtitle = "Test deprecated TLS 1.0/1.1, ciphers, PFS, certificate validity & assign TLS Grade",
        prompt = "Audit TLS/SSL transport and cryptographic health on https://target-domain.com using gb_audit_tls_health. Performs multi-protocol TLS handshakes testing for deprecated TLS 1.0 and TLS 1.1, validates cipher suites and Perfect Forward Secrecy (PFS), inspects certificate expiration and SANs, and assigns a TLS Health Grade (A+ to F)."
    ),
    // ── MASTER ORCHESTRATOR SUITES ──
    StarterPrompt(
        title = "🏆 8 Frontier Vectors Abyss Audit",
        subtitle = "Smuggling, SSTI, Prototype RCE, GraphQL batch, CSWSH, Dependency Confusion, Cache & PKCE",
        prompt = "Execute a non-destructive 8 Frontier Vectors Abyss Audit on https://target-domain.com. Systematically invoke all 8 frontier engines: 1. HTTP Request Smuggling (gb_audit_http_smuggling), 2. Polyglot SSTI Engine Fingerprinting (gb_audit_polyglot_ssti), 3. Prototype Pollution RCE Gadget Chains (gb_audit_prototype_gadgets), 4. GraphQL Batching & Alias Amplification (gb_audit_graphql_batch), 5. Cross-Site WebSocket Hijacking (gb_audit_cswsh), 6. Dependency Confusion & Namespace Squatting (gb_audit_dependency_confusion), 7. Web Cache Deception & Poisoning (gb_audit_web_cache), 8. OAuth2 PKCE & State Entropy (gb_audit_oauth_pkce). Map all findings to SOC 2 and ISO 27001 (gb_audit_compliance) and generate PR-ready code remediations."
    ),
    StarterPrompt(
        title = "🛡️ Full Enterprise Red-Team Audit",
        subtitle = "Perimeter, Headers, Canaries, Auth Matrix, OAST, AST, SQLi & Cloud SSRF",
        prompt = "Perform a full-spectrum comprehensive red-team and AppSec audit on https://target-domain.com. Execute all validation engines systematically: 1. Perimeter mapping (gb_recon) and HTTP headers/verbs (gb_audit_http_headers). 2. Semantic SPA route discovery (gb_audit_semantic_surface) and unauthenticated API auth matrix (gb_audit_auth_matrix). 3. Zero-false-positive canary reflection & DOM sinks (gb_audit_canary_reflection). 4. Token cryptographic hygiene (gb_audit_token_hygiene) and rate-limiting (gb_audit_throttling). 5. Out-of-band canary blind callback testing (gb_audit_oast_callbacks). 6. 3-Pillar deterministic CVE verification (gb_audit_cve_verification). 7. Deep inter-file AST reachability analysis (gb_audit_ast_reachability). 8. Statistical timing differential for blind SQLi (gb_audit_sqli_timing). 9. Cloud metadata SSRF boundary probing (gb_audit_cloud_metadata). 10. Mass assignment schema pollution (gb_audit_mass_assignment). 11. Multi-phase second-order stored injection (gb_audit_second_order). 12. OpenAPI contract fuzzing (gb_audit_openapi_fuzz). 13. Subdomain takeover analyzer (gb_audit_subdomain_takeover). 14. JWT key confusion verification (gb_audit_jwt_key_confusion). Map all findings to SOC 2 / ISO 27001 (gb_audit_compliance) and generate verified PR-ready code remediations."
    ),
    StarterPrompt(
        title = "🌐 Gateway, Cache & Pipeline Desync Suite",
        subtitle = "Probe HTTP request smuggling, Web Cache Deception & WebSocket origin validation",
        prompt = "Audit the reverse proxy, CDN, and gateway tiers on https://target-domain.com. Run gb_audit_http_smuggling for RFC 7230 Content-Length and Transfer-Encoding desyncs, gb_audit_web_cache for static extension path confusion and unkeyed cache poisoning, and gb_audit_cswsh for WebSocket origin handshake validation."
    ),
    StarterPrompt(
        title = "🧬 Backend RCE & Template Engine Suite",
        subtitle = "AST prototype pollution gadget chains, Next.js Server Actions & polyglot SSTI",
        prompt = "Audit backend execution sinks on https://target-domain.com. Scan project files with gb_audit_prototype_gadgets to identify reachable child_process (shell, env, NODE_OPTIONS) and template compiler gadgets, probe candidate endpoints with gb_audit_polyglot_ssti for mathematical template evaluation (${31*37} -> 1147), and trace Server Actions using gb_audit_ast_reachability."
    ),
    StarterPrompt(
        title = "🔐 Auth, OAuth2 & API Surface Matrix",
        subtitle = "OAuth PKCE enforcement, GraphQL batching amplification & BOLA access control",
        prompt = "Audit authentication, API gateways, and authorization boundaries on https://target-domain.com. Run gb_audit_oauth_pkce to verify high-entropy state parameters and SHA-256 PKCE code_challenge enforcement, gb_audit_graphql_batch to test aliased multi-call mutations, and gb_audit_auth_matrix to verify server-side authorization enforcement."
    ),
    StarterPrompt(
        title = "📦 Supply Chain & Cloud Infrastructure Audit",
        subtitle = "Dependency confusion public registry checks, Cloud Metadata SSRF & dangling DNS",
        prompt = "Audit supply chain and infrastructure boundaries on https://target-domain.com. Run gb_audit_dependency_confusion to verify that private packages in package.json are claimed on npmjs.org or mapped in .npmrc, gb_audit_cloud_metadata to test IMDSv1/v2 isolation, and gb_audit_subdomain_takeover for unclaimed CNAME pointers."
    ),

    // ── STAGED RECON AND MULTI-LAYER APPSEC PIPELINES ──
    StarterPrompt(
        title = "Exposure Recon: Port to Proof",
        subtitle = "Open ports → service fingerprints → routes → read-only proof → RCE status",
        prompt = "Run the dedicated staged exposure recon on https://target-domain.com using gb_pipeline_exposure_funnel. Report five stages separately: open TCP ports, protocol handshakes and fingerprints, discovered routes with missing-path baseline, read-only proof of unauthenticated exposure, and remote code execution status. Do not infer RCE from an open port or banner; state clearly when RCE was not tested."
    ),
    StarterPrompt(
        title = "🔐 3-Layer Auth & BOLA Lifecycle Pipeline",
        subtitle = "Layer 1: Public Surface & CORS -> Layer 2: Session Baseline -> Layer 3: Cross-Tenant Replay & CSWSH",
        prompt = "Execute the 3-Layer Authorization & BOLA/IDOR Lifecycle Pipeline on https://target-domain.com using gb_pipeline_bola_lifecycle. Evaluates Layer 1 (Public surface & unauth admin leaks, CORS origin credentials), Layer 2 (Session token entropy, JWT claims, cookie hygiene), and Layer 3 (Cross-tenant object ID parameter replay and WebSocket session invalidation drop checks)."
    ),
    StarterPrompt(
        title = "🔬 3-Pillar Deterministic Reachability Pipeline",
        subtitle = "Pillar 1: Declared CVEs -> Pillar 2: AST Call-Graph Sinks -> Pillar 3: In-Vivo Behavioral Canaries",
        prompt = "Execute the 3-Pillar Deterministic Vulnerability Proof & Reachability Pipeline on https://target-domain.com using gb_pipeline_reachability_proof. Evaluates Pillar 1 (Scans package.json for declared CVE versions), Pillar 2 (Static AST call-graph reachability from HTTP route handlers to vulnerable sinks), and Pillar 3 (Non-destructive in-vivo behavioral canary differential via mathematical polyglots and HTTP framing desyncs)."
    ),
    StarterPrompt(
        title = "⏱️ 3-Layer Blind Vulnerability Pipeline",
        subtitle = "Layer 1: Syntax Leaks -> Layer 2: Statistical Timing Differentials -> Layer 3: OAST Ephemeral Pingbacks",
        prompt = "Execute the 3-Layer Blind Vulnerability Detection Pipeline on https://target-domain.com using gb_pipeline_blind_detection. Evaluates Layer 1 (In-band delimiter reflections and database syntax error leaks), Layer 2 (3-pass statistical timing differentials with standard deviation analysis for blind SQLi), and Layer 3 (Out-of-band OAST ephemeral cryptographic canary callbacks for asynchronous background workers)."
    ),
    StarterPrompt(
        title = "🔄 3-Layer Second-Order Stored Pipeline",
        subtitle = "Layer 1: Mutation Injection -> Layer 2: Downstream Route Traversal -> Layer 3: Headless DOM Taint",
        prompt = "Execute the 3-Layer Second-Order Stored Injection Pipeline on https://target-domain.com using gb_pipeline_second_order. Evaluates Layer 1 (Planting harmless boundary canaries in mutation endpoints), Layer 2 (Crawling downstream profile, export, and admin views for unencoded reflection), and Layer 3 (Headless DOM taint instrumentation checking innerHTML, eval, and unsafe DOM assignments)."
    ),

    // ── DEDICATED FRONTIER VECTORS ──
    StarterPrompt(
        title = "💥 HTTP Request Smuggling & Desync (CWE-444)",
        subtitle = "RFC 7230 dual Content-Length & obfuscated TE probes without socket desync",
        prompt = "Audit https://target-domain.com for HTTP request smuggling and parser desyncs using gb_audit_http_smuggling. Probes RFC 7230 dual Content-Length normalization (400 Bad Request check) and obfuscated Transfer-Encoding requests (TE.TE / CL.TE) without pipeline corruption."
    ),
    StarterPrompt(
        title = "🎯 Polyglot SSTI Engine Fingerprinting (CWE-1336)",
        subtitle = "Mathematical polyglots (${31*37}, {{31*37}}, <%= 31*37 %>) evaluating to 1147",
        prompt = "Audit https://target-domain.com for Server-Side Template Injection using gb_audit_polyglot_ssti. Injects non-destructive mathematical polyglots (${31*37}, {{31*37}}, <%= 31*37 %>, #{31*37}) across discovered endpoints to prove whether template engines (Jinja2, Twig, EJS, Pug) evaluate math to 1147."
    ),
    StarterPrompt(
        title = "🧬 Prototype Pollution RCE Gadget Chains (CWE-1321)",
        subtitle = "AST scan for child_process shell/env/NODE_OPTIONS and EJS gadgets",
        prompt = "Scan backend code and dependencies for prototype pollution RCE gadget chains using gb_audit_prototype_gadgets. Cross-references active merge primitives against child_process (shell, env, NODE_OPTIONS) and template compiler execution sinks."
    ),
    StarterPrompt(
        title = "⚡ GraphQL Batching & Alias Amplification (CWE-400)",
        subtitle = "Safe aliased multi-call queries (a: __typename) and array batches",
        prompt = "Audit https://target-domain.com for GraphQL query complexity and batch amplification using gb_audit_graphql_batch. Probes with non-destructive aliased multi-call queries (a: __typename, b: __typename) and array batches to test gateway batch limits."
    ),
    StarterPrompt(
        title = "🔌 Cross-Site WebSocket Hijacking (CSWSH CWE-1385)",
        subtitle = "Origin handshake differential with evil-attacker.com on 101 Upgrade",
        prompt = "Audit https://target-domain.com for Cross-Site WebSocket Hijacking using gb_audit_cswsh. Probes WebSocket upgrade handshakes with untrusted cross-origin headers (Origin: https://evil-attacker.com) to verify whether the server enforces origin validation on 101 Switching Protocols."
    ),
    StarterPrompt(
        title = "📦 Dependency Confusion & Private Namespace (CWE-427)",
        subtitle = "Verify internal packages against public registry.npmjs.org",
        prompt = "Audit package dependencies for dependency confusion and internal namespace squatting using gb_audit_dependency_confusion. Resolves private and scoped npm packages against public registry.npmjs.org to ensure no internal packages are unclaimed publicly."
    ),
    StarterPrompt(
        title = "🗄️ Web Cache Deception & Poisoning (CWE-524)",
        subtitle = "Static pseudo-extensions (.css, ;test.css) & unkeyed header delta probes",
        prompt = "Audit https://target-domain.com for Web Cache Deception and Cache Poisoning using gb_audit_web_cache. Probes authenticated endpoints with static pseudo-extensions (.css, .js, ;test.css) and unkeyed headers to verify whether CDN caches store private account JSON."
    ),
    StarterPrompt(
        title = "🛡️ OAuth2 PKCE & Pre-Account Takeover (CWE-287)",
        subtitle = "Cryptographic state entropy & SHA-256 code_challenge verification",
        prompt = "Audit OAuth2 login flows on https://target-domain.com using gb_audit_oauth_pkce. Verifies state parameter cryptographic entropy (>3.0 bits/char CSRF protection) and SHA-256 PKCE (code_challenge_method=S256) enforcement."
    ),

    // ── ADVANCED APPSEC SPECIALTIES ──
    StarterPrompt(
        title = "⏱️ Blind SQLi Timing Canary (CWE-89)",
        subtitle = "Statistical standard deviation over 3 requests (50ms vs 2000ms delay)",
        prompt = "Audit https://target-domain.com for blind boolean and time-based SQL injection using gb_audit_sqli_timing. Inject non-destructive timing differentials (50ms baseline vs 2000ms calibrated delay) and compute statistical standard deviation over 3 requests to prove blind SQLi without dumping data."
    ),
    StarterPrompt(
        title = "🔄 Second-Order Stored Injection Tracker",
        subtitle = "Multi-phase tracking: register in Step 1, detect in downstream sinks Step 2",
        prompt = "Audit https://target-domain.com for second-order stored injection using gb_audit_second_order. Track canaries across multi-step flows: register safe canary tokens into profile/mutation endpoints in Step 1, then crawl downstream admin views, exports, and profile displays in Step 2 to detect unescaped reflection."
    ),
    StarterPrompt(
        title = "☁️ Cloud Metadata SSRF & Boundary Probe (IMDSv2 & K8s)",
        subtitle = "Probe loopback, link-local (169.254.169.254) & K8s service tokens",
        prompt = "Audit https://target-domain.com using gb_audit_cloud_metadata. Probe URL fetchers, image proxies, and webhook endpoints with loopback and link-local IP addresses (169.254.169.254 AWS IMDSv1/v2, GCP, Azure, [::1], and /var/run/secrets/kubernetes.io) to verify whether cloud metadata boundaries are strictly enforced."
    ),
    StarterPrompt(
        title = "🧬 Mass Assignment & Privileged Attribute Pollution",
        subtitle = "Inject privileged keys ('role': 'admin', 'credits': 99999) into API bodies",
        prompt = "Audit https://target-domain.com for mass assignment and schema attribute pollution using gb_audit_mass_assignment. Clone legitimate API mutation bodies with privileged parameters injected (role: 'admin', isAdmin: true, permissions: ['*'], credits: 99999) to verify whether ORM models reject unauthorized field mutation."
    ),
    StarterPrompt(
        title = "📜 OpenAPI / Swagger Contract Fuzzer",
        subtitle = "Discover /api-docs and fire boundary type mutations for all endpoints",
        prompt = "Audit https://target-domain.com with the autonomous schema fuzzer using gb_audit_openapi_fuzz. Discover /api-docs, /swagger.json, or OpenAPI contracts and automatically fire deterministic edge-case type mutations (negative numbers, integer overflows, null values) across every declared route."
    ),
    StarterPrompt(
        title = "🌐 Subdomain Takeover & Dangling DNS Analyzer",
        subtitle = "Resolve CNAMEs for NXDOMAIN responses on unclaimed S3, Vercel & GitHub",
        prompt = "Audit https://target-domain.com for subdomain takeover and dangling DNS using gb_audit_subdomain_takeover. Resolve all subdomains, check for NXDOMAIN responses on third-party cloud CNAME targets (AWS S3, GitHub Pages, Vercel, Heroku), and flag dangling pointers before attackers can claim them."
    ),
    StarterPrompt(
        title = "🔑 JWT Key Confusion (CVE-2015-9235)",
        subtitle = "Sign HMAC-SHA256 tokens using server public RSA key (JWKS)",
        prompt = "Audit https://target-domain.com for JWT key confusion and algorithm downgrade using gb_audit_jwt_key_confusion. Fetch server public keys (JWKS), forge token signatures using HMAC-SHA256 with the public key as HMAC secret, and verify if authenticated API routes strictly reject mismatched cryptographic algorithms."
    ),
    StarterPrompt(
        title = "🔬 Non-Destructive 3-Pillar CVE Verification",
        subtitle = "Behavioral differential, dependency reachability & mathematical canary",
        prompt = "Run a non-destructive 3-pillar CVE verification audit on https://target-domain.com using gb_audit_cve_verification and gb_audit_ast_reachability. Prove whether identified issues are live reachable risks or dormant dead code, verify header desync normalizations, and provide exact curl PoCs and regression tests."
    ),
    StarterPrompt(
        title = "📡 Out-of-Band (OAST) Blind Canary Audit",
        subtitle = "Cryptographic tokens for blind SSRF & Host header callbacks",
        prompt = "Audit https://target-domain.com using Out-of-Band Canary Protocols (gb_audit_oast_callbacks). Probe candidate webhook, redirect, and proxy parameters with ephemeral cryptographic tokens to test for blind SSRF and Host header callbacks without causing harm."
    ),
    StarterPrompt(
        title = "🔐 Business Logic & Access Control Matrix (BOLA)",
        subtitle = "Strip tokens to test unauthenticated API mutations and role escalation",
        prompt = "Perform an authorization matrix and broken access control (BOLA/IDOR) audit on https://target-domain.com using gb_audit_auth_matrix and gb_audit_semantic_surface. Extract administrative routes and test whether backend endpoints strictly enforce server-side authorization."
    ),
    StarterPrompt(
        title = "⚡ Canary Reflection & Dynamic DOM Sink Taint",
        subtitle = "Harmless boundary probes ('><gbtest>) & innerHTML sinks",
        prompt = "Audit input validation on https://target-domain.com using gb_audit_canary_reflection and gb_audit_dom_sinks. Probe URL parameters and forms with harmless boundary delimiters (__gbcanary_xxxx'><gbtest>) to mathematically prove whether inputs are reflected unencoded, and trace DOM sink taint."
    ),
    StarterPrompt(
        title = "📊 Enterprise Compliance & Hardening Directives",
        subtitle = "Map findings to SOC 2 Type II, ISO 27001 & PCI-DSS v4.0",
        prompt = "Perform a compliance and security hardening assessment on https://target-domain.com. Run gb_recon, gb_audit_http_headers, and gb_audit_compliance to evaluate SOC 2 Trust Services Criteria, ISO 27001 controls, and PCI-DSS v4.0 requirements, and generate drop-in Nginx and application configuration patches."
    )
).map { chip ->
    if (chip.title.contains("6-Point")) chip.copy(prompt = chip.prompt +
        " Report observed evidence separately from suspected and confirmed vulnerabilities. A banner or open port " +
        "alone does not confirm RCE. Check affected versions against an official advisory and account for vendor " +
        "backports. Treat failed and untested probes as unknown, and only assess DNS, TLS and compliance controls " +
        "for an identified domain and verified applicable scope. Include evidence and source links for every finding.")
    else chip
}

val ASSISTANT_PROMPT_CHIPS = listOf(
    StarterPrompt(
        title = "💬 Facebook Engagement & Alerts",
        subtitle = "Check reactions, messages and pending leads",
        prompt = "Anything on Facebook I should react to?"
    ),
    StarterPrompt(
        title = "⏳ Pending Approvals",
        subtitle = "Review drafts and queued actions",
        prompt = "What's waiting for my approval?"
    ),
    StarterPrompt(
        title = "👀 LinkedIn Watcher Status",
        subtitle = "Monitor replies and audience comments",
        prompt = "Keep an eye on replies to my LinkedIn posts"
    ),
    StarterPrompt(
        title = "⚙️ Watcher Health & Diagnostics",
        subtitle = "Inspect why automations drafted nothing today",
        prompt = "Why did the watcher draft nothing today?"
    )
)


data class ProbedEndpointItem(
    val path: String,
    val method: String = "GET",
    val source: String = "frontend_bundle",
    val status: Int = 200,
    val securityStatus: String = "PUBLIC",
    val finding: String = "",
    val snippet: String = ""
)

data class ManagedAppTarget(
    val id: String,
    val name: String,
    val url: String,
    val isCluster: Boolean,
    val postureGrade: String = "Not assessed",
    val postureScore: Int = -1,
    val subdomainsCount: Int = 1,
    val category: String = "Platform App",
    val description: String = "",
    val profile: String = "default",
    val sourceEvidenceId: Long = -1L,
    val sourceCidr: String = ""
)

val DEFAULT_MANAGED_APPS = emptyList<ManagedAppTarget>()

val RECON_SUGGESTIONS = RECON_PROMPT_CHIPS.map { it.title }
val ASSISTANT_SUGGESTIONS = ASSISTANT_PROMPT_CHIPS.map { it.title }

@Composable
fun AssistantScreen(ui: AssistantUi, act: AssistantActions, modifier: Modifier = Modifier, topInset: Modifier = Modifier) {
    val cs = MaterialTheme.colorScheme
    val chat = ui.chat.value
    val live = chat?.live
    var history by remember { mutableStateOf(false) }
    var stepsOpen by remember { mutableStateOf<Long?>(null) }   // which assistant turn shows its steps (by t)
    var composerText by remember { mutableStateOf("") }
    val initialSavedUrl = remember {
        try { AssistantHooks.getSelectedTargetUrl?.invoke()?.takeIf { it.isNotBlank() } } catch (e: Exception) { null } ?: "https://my-app.engineer"
    }
    var targetAppUrl by remember { mutableStateOf(initialSavedUrl) }

    val initialSavedApps = remember {
        try {
            val raw = AssistantHooks.getManagedAppsJson?.invoke()
            if (!raw.isNullOrBlank()) decodeManagedApps(raw) else DEFAULT_MANAGED_APPS
        } catch (e: Exception) { DEFAULT_MANAGED_APPS }
    }
    var managedApps by remember { mutableStateOf(initialSavedApps) }

    LaunchedEffect(Unit) {
        try {
            val u = AssistantHooks.getSelectedTargetUrl?.invoke()
            if (!u.isNullOrBlank() && u != targetAppUrl) {
                targetAppUrl = u
            }
            val a = AssistantHooks.getManagedAppsJson?.invoke()
            if (!a.isNullOrBlank()) {
                val decoded = decodeManagedApps(a)
                if (decoded.isNotEmpty()) managedApps = decoded
            }
        } catch (e: Exception) {}
    }

    val updateTargetUrl: (String) -> Unit = { newUrl ->
        targetAppUrl = newUrl
        try {
            AssistantHooks.saveSelectedTargetUrl?.invoke(newUrl)
        } catch (e: Exception) {}
    }

    val updateManagedAppsList: (List<ManagedAppTarget>) -> Unit = { newList ->
        managedApps = newList
        try {
            AssistantHooks.saveManagedAppsJson?.invoke(encodeManagedApps(newList))
        } catch (e: Exception) {}
    }

    LaunchedEffect(ui.pendingImport.value) {
        ui.pendingImport.value?.let { imported ->
            val existing = managedApps.firstOrNull { it.id == imported.id }
            updateManagedAppsList(if (existing == null) listOf(imported) + managedApps else
                managedApps.map { if (it.id == imported.id) imported.copy(profile = it.profile) else it })
            updateTargetUrl(imported.url)
            ui.selectedAgent.value = "recon"
            ui.pendingImport.value = null
        }
    }

    var showUrlInput by remember { mutableStateOf(false) }
    var showAppMap by remember { mutableStateOf(false) }
    var showAppManager by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val turnCount = chat?.turns?.size ?: 0
    LaunchedEffect(turnCount, live?.steps?.size, live == null) { if (turnCount > 0) listState.animateScrollToItem(turnCount + 2) }

    val backdrop = ui.backdrop.value
    Box(modifier.fillMaxSize().background(cs.background)) {
        // THE LIVE BROWSER BEHIND THE CHAT: the frame the agent is looking at, softened and darkened so
        // the timeline stays readable; brighter while a turn runs, resting when it is done.
        if (backdrop != null) {
            val scrim by animateColorAsState(if (live != null) Color.Black.copy(alpha = 0.60f) else Color.Black.copy(alpha = 0.80f), label = "scrim")
            androidx.compose.foundation.Image(backdrop, contentDescription = null, modifier = Modifier.fillMaxSize().blur(3.dp), contentScale = androidx.compose.ui.layout.ContentScale.Crop, alignment = Alignment.TopCenter)
            Box(Modifier.fillMaxSize().background(scrim))
            Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Brush.verticalGradient(0f to cs.background.copy(alpha = 0.85f), 0.18f to Color.Transparent, 0.82f to Color.Transparent, 1f to cs.background.copy(alpha = 0.9f))))
        }
        Surface(color = if (backdrop != null) Color.Transparent else cs.background, contentColor = cs.onBackground, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().then(topInset)) {
                Header(chat, live, ui, onHistory = { act.onRefreshChats(); history = true }, onNew = { act.onNewWithAgent?.invoke(ui.selectedAgent.value) ?: act.onNew() }, onSettings = act.onSettings, onClose = act.onClose)
                AgentToggleBar(ui = ui, act = act)
                if (ui.selectedAgent.value == "recon") {
                    TargetAppBar(
                        targetUrl = targetAppUrl,
                        showInput = showUrlInput,
                        managedCount = managedApps.size,
                        isCluster = managedApps.find { it.url.trimEnd('/') == targetAppUrl.trimEnd('/') }?.isCluster ?: false,
                        onToggleInput = { showUrlInput = !showUrlInput },
                        onChangeUrl = { updateTargetUrl(it) },
                        onOpenAppManager = { showAppManager = true },
                        onOpenAppMap = { showAppMap = true }
                    )
                }
                // selectedAgent is user-controlled via AgentToggleBar and HistorySheet
                LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = listState, contentPadding = PaddingValues(horizontal = 14.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    item {
                        if (!ui.canAnswer()) ConnectCard(act.onConnect)
                        else if (chat == null || chat.turns.isEmpty()) EmptyState(agentType = ui.selectedAgent.value, targetUrl = targetAppUrl,
                            clusterConnected = ui.connected.value, onSelectChip = { composerText = it },
                            onOpenAppMap = { showAppMap = true }, onOpenAppManager = { showAppManager = true })
                    }
                    if (chat != null) items(chat.turns, key = { it.t.toString() + it.role }) { t ->
                        if (t.role == "user") UserTurn(t) else AssistantTurnCard(t, expanded = stepsOpen == t.t, onToggle = { stepsOpen = if (stepsOpen == t.t) null else t.t }, onCard = act.onCard, onOpenUrl = act.onOpenUrl, decode = ui.decodeImage)
                    }
                    if (live != null) item(key = "live") { LiveCard(live, act.onStop, decode = ui.decodeImage) }
                    if (ui.error.value.isNotBlank()) item(key = "err") { ErrorRow(ui.error.value) }
                    item { Spacer(Modifier.height(6.dp)) }
                }
                Composer(live != null, ui.canAnswer(), text = composerText, onTextChange = { composerText = it }, onSend = { prompt -> act.onSend(prompt); composerText = "" })
            }
        }
        if (history) HistorySheet(ui.chats.value, chat?.id, initialAgent = ui.selectedAgent.value, onOpen = { id -> val c = ui.chats.value.firstOrNull { it.id == id }; if (c != null && c.agentType.isNotBlank()) ui.selectedAgent.value = c.agentType; act.onOpen(id); history = false }, onDelete = act.onDelete, onNewWithAgent = { agent -> ui.selectedAgent.value = agent; act.onNewWithAgent?.invoke(agent) ?: act.onNew(); history = false }, onClose = { history = false })
        val defaultClusterProfiles = remember {
            listOf(
                "default", "operator", "pentest", "admin_session", "bugcrowd", "hackerone",
                "facebook", "linkedin", "google", "github", "reddit", "youtube", "upwork",
                "producthunt", "indiehackers", "hackernews", "klingai", "adobefirefly", "elevenlabs",
                "algora", "capcut", "googleads", "googletrends", "suno", "realjob", "remoteok"
            )
        }
        val allAvailableProfiles = remember(managedApps) {
            val fromHook = AssistantHooks.getAvailableProfiles?.invoke() ?: emptyList<String>()
            val fromApps = managedApps.map { it.profile }.filter { it.isNotBlank() }
            (fromHook + fromApps + defaultClusterProfiles).filter { it.isNotBlank() }.distinct()
        }

        if (showAppMap) {
            val currentApp = managedApps.firstOrNull { it.url.trimEnd('/') == targetAppUrl.trimEnd('/') }
            AppMapSheet(
                targetUrl = targetAppUrl,
                chat = chat,
                appProfile = currentApp?.profile ?: "default",
                availableProfiles = allAvailableProfiles,
                onUpdateProfile = { newProf ->
                    if (currentApp != null) {
                        val updated = managedApps.map { if (it.id == currentApp.id) it.copy(profile = newProf) else it }
                        updateManagedAppsList(updated)
                    }
                },
                onClose = { showAppMap = false },
                onLaunchAudit = { prompt ->
                    if (ui.connected.value) act.onSend(prompt)
                    else ui.error.value = "Named recon tools require a cluster connection. The on-device baseline is available in Security Recon."
                    showAppMap = false
                },
                onOpenAppManager = {
                    showAppMap = false
                    showAppManager = true
                }
            )
        }
        if (showAppManager) {
            AppManagerSheet(
                apps = managedApps,
                activeUrl = targetAppUrl,
                availableProfiles = allAvailableProfiles,
                onSelectApp = { app ->
                    updateTargetUrl(app.url)
                    showAppManager = false
                },
                onViewAppMap = { app ->
                    updateTargetUrl(app.url)
                    showAppManager = false
                    showAppMap = true
                },
                onUpdateProfile = { app, newProf ->
                    val updated = managedApps.map { if (it.id == app.id) it.copy(profile = newProf) else it }
                    updateManagedAppsList(updated)
                },
                onAddApp = { name, url, profile ->
                    var cleaned = url.trim()
                    if (cleaned.isNotBlank() && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
                        cleaned = "https://" + cleaned
                    }
                    val id = "app-" + currentTimeMillisCompat()
                    val newApp = ManagedAppTarget(
                        id = id,
                        name = name.ifBlank { cleaned.replace("https://", "").replace("http://", "").substringBefore("/") },
                        url = cleaned,
                        isCluster = false,
                        postureGrade = "Not assessed",
                        postureScore = -1,
                        subdomainsCount = 1,
                        category = "External Target",
                        description = "User-registered application target",
                        profile = profile.ifBlank { "default" }
                    )
                    val updated = listOf(newApp) + managedApps
                    updateManagedAppsList(updated)
                    updateTargetUrl(cleaned)
                },
                onDeleteApp = { app ->
                    val updated = managedApps.filter { it.id != app.id }
                    updateManagedAppsList(updated)
                    if (targetAppUrl.trimEnd('/') == app.url.trimEnd('/') && updated.isNotEmpty()) {
                        updateTargetUrl(updated.first().url)
                    }
                },
                onViewRangeEvidence = { id -> act.onViewRangeEvidence?.invoke(id) },
                onClose = { showAppManager = false }
            )
        }
    }
}

/* ── header ─────────────────────────────────────────────────────────────────────────────────────── */
@Composable
private fun Header(chat: AssistantChatView?, live: AssistantLive?, ui: AssistantUi, onHistory: () -> Unit, onNew: () -> Unit, onSettings: () -> Unit, onClose: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().background(cs.surface.copy(alpha = 0.88f)).padding(start = 14.dp, end = 4.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(chat?.title?.ifBlank { "Agent" } ?: "Agent", style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (live != null) { PulseDot(Brand); Spacer(Modifier.width(6.dp)) }
                val sub = when {
                    live != null -> (live.steps.lastOrNull()?.label ?: "Thinking…") + (ui.backdropProfile.value.takeIf { it.isNotBlank() }?.let { " · in $it" } ?: "")
                    ui.onDevice.value.isNotBlank() && ui.selectedAgent.value != "recon" -> "on this device · ${ui.onDevice.value}"
                    ui.model.value.isNotBlank() -> "on Ghost Browser · ${ui.model.value}"
                    ui.connected.value -> "on Ghost Browser"
                    else -> "not connected"
                }
                Text(sub, color = if (live != null) Brand else cs.onSurfaceVariant, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        IconButton(onClick = onHistory) { Icon(Icons.Default.History, "Chats", tint = cs.onSurfaceVariant) }
        IconButton(onClick = onNew) { Icon(Icons.Default.Add, "New chat", tint = cs.onSurfaceVariant) }
        IconButton(onClick = onSettings) { Icon(Icons.Default.Tune, "AI model", tint = cs.onSurfaceVariant) }
        IconButton(onClick = onClose) { Icon(Icons.Default.Close, "Close", tint = cs.onSurfaceVariant) }
    }
}

@Composable
fun PulseDot(color: Color, size: Int = 8) {
    val t = rememberInfiniteTransition(label = "pulse")
    val a by t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(900, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "a")
    Box(Modifier.size(size.dp).alpha(a).clip(CircleShape).background(color))
}

/* ── turns ──────────────────────────────────────────────────────────────────────────────────────── */
@Composable
private fun UserTurn(t: AssistantTurn) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Surface(color = if (t.spoken) cs.surfaceVariant else Brand, contentColor = if (t.spoken) cs.onSurface else BrandOn,
            shape = RoundedCornerShape(18.dp, 18.dp, 4.dp, 18.dp), modifier = Modifier.widthIn(max = 320.dp)) {
            SelectionContainer {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                    if (t.spoken) Text("while it worked", fontSize = 10.sp, color = cs.onSurfaceVariant)
                    Text(t.text, fontSize = 15.sp, lineHeight = 21.sp)
                }
            }
        }
    }
}

@Composable
private fun AssistantTurnCard(t: AssistantTurn, expanded: Boolean, onToggle: () -> Unit, onCard: (AssistantCard) -> Unit, onOpenUrl: (String) -> Unit, decode: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)? = null) {
    val cs = MaterialTheme.colorScheme
    val stripe = when (t.status) { "blocked" -> Color(0xFFE0A100); "error", "stopped" -> Color(0xFFE5484D); else -> Color.Transparent }
    var details by remember { mutableStateOf(false) }
    // a file the owner asked for saves itself to the device once the turn has landed (once per file)
    LaunchedEffect(t.t) {
        val saveF = AssistantHooks.saveFile ?: return@LaunchedEffect
        t.steps.filter { it.download.isNotBlank() && it.download !in AssistantHooks.autoSaved }.forEach { s -> AssistantHooks.autoSaved += s.download; saveF(s.download, s.fileName) }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Box(Modifier.padding(top = 6.dp, end = 10.dp).size(22.dp).clip(CircleShape).background(Brand.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
            Icon(Icons.Default.AutoAwesome, null, tint = Brand, modifier = Modifier.size(13.dp))
        }
        Column(Modifier.weight(1f)) {
            Surface(color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(4.dp, 18.dp, 18.dp, 18.dp), border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.6f))) {
                // the status stripe is DRAWN, not laid out: an IntrinsicSize.Min row measured the text at its
                // narrowest width (one word per line) and grew the card into a tall blank box
                Box(Modifier.drawBehind { if (stripe != Color.Transparent) drawRect(stripe, size = androidx.compose.ui.geometry.Size(3.dp.toPx(), size.height)) }) {
                    Column(Modifier.padding(start = if (stripe != Color.Transparent) 17.dp else 14.dp, end = 14.dp, top = 12.dp, bottom = 12.dp)) {
                        if (t.status == "blocked") Label("Could not finish", Color(0xFFE0A100))
                        if (t.status == "stopped") Label("Stopped", Color(0xFFE5484D))
                        MarkdownText(t.text, onOpenUrl = onOpenUrl)
                        // THE RESULT ITSELF — the picture, the song, the file — belongs in the answer, not under a fold
                        val results = t.steps.filter { it.imageData.isNotBlank() || it.download.isNotBlank() }
                        if (results.isNotEmpty()) { Spacer(Modifier.height(8.dp)); results.forEach { s -> StepMedia(s, decode, inAnswer = true) } }
                        // a recording the turn started: its own card (live, then playable, then downloadable), once per recording
                        val recIds = (t.cards.filter { it.kind == "recording" }.map { it.id } + t.steps.map { it.recording }).filter { it.isNotBlank() }.distinct()
                        recIds.forEach { id -> Spacer(Modifier.height(8.dp)); RecordingCard(id) }
                        val rawChips = t.cards.filter { it.kind != "recording" }
                        val isReportTurn = t.text.contains("Audit", ignoreCase = true) ||
                                           t.text.contains("Critical", ignoreCase = true) ||
                                           t.text.contains("Remediation", ignoreCase = true) ||
                                           t.text.contains("Vulnerabilit", ignoreCase = true) ||
                                           t.text.contains("Exposed", ignoreCase = true) ||
                                           rawChips.any { it.title.contains("Site", ignoreCase = true) || it.title.contains("Exposed", ignoreCase = true) }

                        val hasPdf = rawChips.any { it.kind == "pdf" || it.title.contains("pdf", ignoreCase = true) }
                        val chips = if (!hasPdf && isReportTurn) {
                            rawChips + AssistantCard(kind = "pdf", title = "Save Report as PDF")
                        } else {
                            rawChips
                        }

                        if (chips.isNotEmpty()) {
                            Spacer(Modifier.height(10.dp))
                            FlowRowCompat(chips.map { c ->
                                {
                                    CardChip(c) {
                                        if (c.kind == "pdf") onCard(c.copy(url = t.text, id = t.details))
                                        else onCard(c)
                                    }
                                }
                            })
                        }
                        if (t.details.isNotBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Text(if (details) "Hide details" else "Details", color = Brand, fontSize = 12.sp, modifier = Modifier.clickable { details = !details })
                            if (details) MarkdownText(t.details, Modifier.padding(top = 6.dp), fontSize = 13.sp, onOpenUrl = onOpenUrl)
                        }
                    }
                }
            }
            if (t.steps.isNotEmpty()) {
                Row(Modifier.padding(start = 6.dp, top = 6.dp).clickable { onToggle() }, verticalAlignment = Alignment.CenterVertically) {
                    Icon(if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null, tint = cs.onSurfaceVariant, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("${t.steps.size} step${if (t.steps.size == 1) "" else "s"} · ${t.steps.take(3).joinToString(", ") { it.label.lowercase() }}${if (t.steps.size > 3) "…" else ""}", color = cs.onSurfaceVariant, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (expanded) StepTimeline(t.steps, done = true, decode = decode, showMedia = false)
            }
        }
    }
}

@Composable
private fun Label(text: String, color: Color) {
    Text(text.uppercase(), color = color, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.8.sp, modifier = Modifier.padding(bottom = 6.dp))
}

@Composable
private fun CardChip(c: AssistantCard, onClick: () -> Unit) {
    val pdfEmerald = Color(0xFF10B981)
    val isPdf = c.kind == "pdf" || c.title.contains("pdf", ignoreCase = true)
    val icon = when {
        c.kind == "results" -> Icons.Default.Inbox
        c.kind == "approvals" -> Icons.Default.Verified
        c.kind == "choice" -> Icons.Default.TouchApp
        c.kind == "recon" -> Icons.Default.Shield
        isPdf -> Icons.Default.Download
        else -> Icons.Default.OpenInNew
    }

    if (c.kind == "choice") {
        Button(
            onClick = onClick,
            shape = RoundedCornerShape(12.dp),
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Brand.copy(alpha = 0.14f), contentColor = MaterialTheme.colorScheme.onSurface),
            border = BorderStroke(1.dp, Brand.copy(alpha = 0.55f))
        ) {
            Icon(icon, null, tint = Brand, modifier = Modifier.size(15.dp))
            Spacer(Modifier.width(6.dp))
            Text(c.title.ifBlank { "Yes" }, fontSize = 13.sp)
        }
    } else if (isPdf) {
        AssistChip(
            onClick = onClick,
            label = { Text(c.title.ifBlank { "Save Report as PDF" }, fontSize = 12.sp, fontWeight = FontWeight.SemiBold) },
            leadingIcon = { Icon(icon, null, tint = pdfEmerald, modifier = Modifier.size(15.dp)) },
            colors = AssistChipDefaults.assistChipColors(
                containerColor = pdfEmerald.copy(alpha = 0.12f),
                labelColor = pdfEmerald
            ),
            border = AssistChipDefaults.assistChipBorder(enabled = true, borderColor = pdfEmerald.copy(alpha = 0.6f))
        )
    } else {
        AssistChip(
            onClick = onClick,
            label = {
                Text(
                    c.title.ifBlank {
                        when (c.kind) {
                            "results" -> "Open results"
                            "approvals" -> "Open approvals"
                            "recon" -> "Open ReconForge"
                            else -> "Open"
                        }
                    },
                    fontSize = 12.sp
                )
            },
            leadingIcon = { Icon(icon, null, tint = Brand, modifier = Modifier.size(15.dp)) },
            border = AssistChipDefaults.assistChipBorder(enabled = true, borderColor = Brand.copy(alpha = 0.5f))
        )
    }
}

/** Chips that wrap onto the next line instead of squeezing each other (a chunked Row shrank the third chip to one character per line). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FlowRowCompat(items: List<@Composable () -> Unit>) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) { items.forEach { it() } }
}

@Composable
private fun StepTimeline(
    steps: List<AssistantStep>,
    done: Boolean,
    current: Boolean = false,
    decode: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)? = null,
    showMedia: Boolean = true
) {
    Column(Modifier.padding(start = 4.dp, top = 6.dp, end = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        steps.forEachIndexed { i, s ->
            val last = i == steps.lastIndex
            val isCurrentActive = current && last
            if (s.name == "thought") {
                ThoughtStepCard(s, isLive = isCurrentActive)
            } else {
                ToolStepCard(s, isCurrent = isCurrentActive, done = done, decode = decode, showMedia = showMedia)
            }
        }
    }
}

@Composable
private fun ThoughtStepCard(s: AssistantStep, isLive: Boolean) {
    val cs = MaterialTheme.colorScheme
    val cleanText = s.text.trim()
    var expanded by remember(cleanText) { mutableStateOf(isLive || cleanText.length <= 260) }
    val words = remember(cleanText) { if (cleanText.isBlank()) 0 else cleanText.split(Regex("\\s+")).filter { it.isNotBlank() }.size }

    Surface(
        color = Brand.copy(alpha = 0.07f),
        contentColor = cs.onSurface,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, Brand.copy(alpha = if (isLive) 0.55f else 0.25f)),
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 9.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded }
            ) {
                if (isLive) {
                    PulseDot(Brand, 8)
                } else {
                    Icon(Icons.Default.AutoAwesome, null, tint = Brand, modifier = Modifier.size(15.dp))
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    text = if (isLive) "Thinking & Strategy (live)" else s.label.ifBlank { "Thinking & Reasoning" },
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Brand,
                    modifier = Modifier.weight(1f)
                )
                if (words > 0) {
                    Text(
                        text = "$words words",
                        fontSize = 10.5.sp,
                        color = cs.onSurfaceVariant.copy(alpha = 0.8f),
                        modifier = Modifier.padding(end = 6.dp)
                    )
                }
                Icon(
                    imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    contentDescription = if (expanded) "Collapse" else "Expand",
                    tint = cs.onSurfaceVariant,
                    modifier = Modifier.size(16.dp)
                )
            }

            if (cleanText.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                SelectionContainer {
                    if (expanded || cleanText.length <= 260) {
                        Text(
                            text = cleanText,
                            fontSize = 12.sp,
                            lineHeight = 17.5.sp,
                            color = cs.onSurface.copy(alpha = 0.92f)
                        )
                    } else {
                        Text(
                            text = cleanText.take(240) + "…",
                            fontSize = 12.sp,
                            lineHeight = 17.5.sp,
                            color = cs.onSurface.copy(alpha = 0.82f)
                        )
                    }
                }
                if (!isLive && cleanText.length > 260) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = if (expanded) "Show less ↑" else "Show full thinking (" + cleanText.length + " chars) ↓",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Brand,
                        modifier = Modifier.clickable { expanded = !expanded }
                    )
                }
            }
        }
    }
}

@Composable
private fun ToolStepCard(
    s: AssistantStep,
    isCurrent: Boolean,
    done: Boolean,
    decode: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)?,
    showMedia: Boolean
) {
    val cs = MaterialTheme.colorScheme
    var showFullArgs by remember { mutableStateOf(false) }
    var showFullResult by remember { mutableStateOf(false) }

    val isVuln = s.text.contains("VULNERABLE", ignoreCase = true) || s.text.contains("CRITICAL", ignoreCase = true)
    val isSecure = s.text.contains("SECURE", ignoreCase = true) || s.text.contains("Grade A", ignoreCase = true)

    Row(verticalAlignment = Alignment.Top, modifier = Modifier.fillMaxWidth()) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(18.dp).padding(top = 3.dp)) {
            when {
                isCurrent -> PulseDot(Brand, 8)
                isVuln -> Icon(Icons.Default.Warning, null, tint = Color(0xFFE5484D), modifier = Modifier.size(15.dp))
                isSecure -> Icon(Icons.Default.CheckCircle, null, tint = Color(0xFF10B981), modifier = Modifier.size(15.dp))
                else -> Box(Modifier.size(6.dp).clip(CircleShape).background(if (done) cs.onSurfaceVariant.copy(alpha = 0.6f) else Brand))
            }
        }
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(s.label, color = cs.onSurface, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                if (isVuln) {
                    Surface(color = Color(0xFFE5484D).copy(alpha = 0.15f), shape = RoundedCornerShape(4.dp)) {
                        Text("FINDING", color = Color(0xFFE5484D), fontSize = 9.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
                    }
                } else if (isSecure) {
                    Surface(color = Color(0xFF10B981).copy(alpha = 0.15f), shape = RoundedCornerShape(4.dp)) {
                        Text("PASS", color = Color(0xFF10B981), fontSize = 9.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
                    }
                }
            }

            // Arguments row
            val sub = s.args.takeIf { it.isNotBlank() && it != "{}" }?.let { humanArgs(it) } ?: ""
            if (sub.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = if (showFullArgs) s.args else sub,
                        color = cs.onSurfaceVariant,
                        fontSize = 11.sp,
                        maxLines = if (showFullArgs) 8 else 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (s.args.length > 50) {
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (showFullArgs) "less" else "args",
                            color = Brand,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.clickable { showFullArgs = !showFullArgs }
                        )
                    }
                }
            }

            // Results row
            if (s.text.isNotBlank() && !s.text.trimStart().startsWith("{") && !s.text.trimStart().startsWith("[")) {
                Spacer(Modifier.height(3.dp))
                val resColor = if (isVuln) Color(0xFFE5484D) else if (isSecure) Color(0xFF10B981) else cs.onSurfaceVariant
                if (s.text.length <= 180) {
                    SelectionContainer {
                        Text(s.text, color = resColor, fontSize = 11.5.sp, lineHeight = 16.sp)
                    }
                } else {
                    SelectionContainer {
                        Text(
                            text = if (showFullResult) s.text else (s.text.take(170) + "…"),
                            color = resColor,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp
                        )
                    }
                    Text(
                        text = if (showFullResult) "Collapse output ↑" else "Show full output (" + s.text.length + " chars) ↓",
                        color = Brand,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 2.dp).clickable { showFullResult = !showFullResult }
                    )
                }
            }

            if (showMedia) StepMedia(s, decode, showRecording = !done)
        }
    }
}

/** The media a step produced — a picture (with Save), or a file card (play/open + Save). Shown in the answer for done turns, in the timeline while live. */
@Composable
private fun StepMedia(s: AssistantStep, decode: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)?, inAnswer: Boolean = false, showRecording: Boolean = true) {
    val cs = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth()) {
                    // a recording this step started: its live card, right where it began (a finished turn shows it in the answer instead)
                    if (s.recording.isNotBlank() && !inAnswer && showRecording) RecordingCard(s.recording, Modifier.padding(top = 6.dp))
                    // a captured FILE that is not a picture (a video, a PDF, an export): a card with Save
                    if (s.download.isNotBlank() && s.imageData.isBlank()) {
                        val saveF = AssistantHooks.saveFile
                        var saved by remember(s.download) { mutableStateOf(s.download in AssistantHooks.autoSaved) }
                        Surface(color = cs.surfaceVariant.copy(alpha = 0.6f), shape = RoundedCornerShape(10.dp), modifier = Modifier.padding(top = 6.dp).fillMaxWidth()) {
                            // kind from the server when it sends one; the file name tells the rest (an older server, a bare download)
                            val ext = s.fileName.substringAfterLast('.', "").lowercase()
                            val isAudio = s.fileKind == "audio" || s.fileMime.startsWith("audio/") || ext in setOf("mp3", "wav", "m4a", "ogg", "aac", "flac", "opus")
                            val isVideo = s.fileKind == "video" || s.fileMime.startsWith("video/") || ext in setOf("mp4", "webm", "mov", "mkv")
                            val media = isAudio || isVideo
                            val play = AssistantHooks.playMedia
                            val nowPlaying = AssistantHooks.playing.value == s.download
                            Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                // a song or a clip plays from the card, like a picture shows
                                if (media && play != null) {
                                    FilledIconButton(onClick = { play(s.download, s.fileName, s.fileMime) }, modifier = Modifier.size(36.dp), colors = IconButtonDefaults.filledIconButtonColors(containerColor = Brand, contentColor = BrandOn)) {
                                        Icon(if (nowPlaying) Icons.Default.Stop else if (isAudio) Icons.Default.PlayArrow else Icons.Default.PlayCircle, if (isAudio) "Play" else "Open", modifier = Modifier.size(20.dp))
                                    }
                                } else Icon(Icons.Default.InsertDriveFile, null, tint = Brand, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(8.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(s.fileName.ifBlank { "file" }, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    if (media) Text(if (nowPlaying) "playing…" else if (isAudio) "tap to play" else "tap to open in the player", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                }
                                if (saveF != null) TextButton(onClick = { saveF(s.download, s.fileName); saved = true }, contentPadding = PaddingValues(horizontal = 8.dp)) { Icon(if (saved) Icons.Default.Check else Icons.Default.Download, null, modifier = Modifier.size(14.dp)); Spacer(Modifier.width(4.dp)); Text(if (saved) "Saved" else "Save", fontSize = 12.sp) }
                            }
                        }
                    }
                    // the picture the tool took — what the agent was looking at
                    if (s.imageData.isNotBlank() && decode != null) {
                        val bmp = remember(s.imageData) { try { decode(s.imageData) } catch (e: Throwable) { null } }
                        if (bmp != null) {
                            androidx.compose.foundation.Image(bmp, contentDescription = "what the agent saw", modifier = Modifier.padding(top = 6.dp).fillMaxWidth().heightIn(max = 260.dp).clip(RoundedCornerShape(10.dp)), contentScale = androidx.compose.ui.layout.ContentScale.FillWidth, alignment = Alignment.TopCenter)
                            // the file itself (a generated image) or the frame: one tap saves it to the device
                            val save = AssistantHooks.saveImage
                            if (save != null) {
                                var saved by remember(s.imageData) { mutableStateOf(false) }
                                val name = s.fileName.ifBlank { s.image.substringAfterLast('/').ifBlank { "ghost-picture.jpg" } }
                                AssistChip(onClick = { save(s.imageData, name); saved = true }, modifier = Modifier.padding(top = 4.dp),
                                    label = { Text(if (saved) "Saved to device" else if (s.download.isNotBlank()) "Save ${s.fileName.ifBlank { "file" }}" else "Save picture", fontSize = 11.sp) },
                                    leadingIcon = { Icon(if (saved) Icons.Default.Check else Icons.Default.Download, null, tint = Brand, modifier = Modifier.size(14.dp)) })
                            }
                        }
                    }
    }
}

/** {"watcherId":"facebook-post-watcher","seconds":300} → watcherId facebook-post-watcher · seconds 300 */
private fun humanArgs(json: String): String = Regex("\"([^\"]+)\"\\s*:\\s*(\"([^\"]*)\"|[^,}]+)").findAll(json)
    .joinToString(" · ") { m -> m.groupValues[1] + " " + (m.groups[3]?.value ?: m.groupValues[2]).take(60) }.take(140)

/* ── live turn ─────────────────────────────────────────────────────────────────────────────────── */
@Composable
private fun LiveCard(live: AssistantLive, onStop: () -> Unit, decode: ((String) -> androidx.compose.ui.graphics.ImageBitmap?)? = null) {
    val cs = MaterialTheme.colorScheme
    var now by remember { mutableStateOf(0L) }
    LaunchedEffect(live.jobId) { while (true) { now = currentTimeMillisCompat(); delay(1000) } }
    val secs = if (live.startedAt > 0 && now > 0) ((now - live.startedAt) / 1000).coerceAtLeast(0) else 0
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Box(Modifier.padding(top = 6.dp, end = 10.dp).size(22.dp).clip(CircleShape).background(Brand.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) { PulseDot(Brand, 8) }
        Surface(color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(4.dp, 18.dp, 18.dp, 18.dp), border = BorderStroke(1.dp, Brand.copy(alpha = 0.45f)), modifier = Modifier.weight(1f)) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
                val stopping = live.status == "stopping"
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (stopping) "Stopping…" else live.steps.lastOrNull()?.label ?: live.status.takeIf { live.jobId.startsWith("local-") && it.endsWith("…") || it.endsWith("two.") } ?: "Thinking it through…", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    Text(if (secs >= 60) "${secs / 60}m ${secs % 60}s" else "${secs}s", color = cs.onSurfaceVariant, fontSize = 11.sp)
                }
                if (live.tasks.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    live.tasks.forEach { tk ->
                        Row(verticalAlignment = Alignment.Top, modifier = Modifier.padding(vertical = 2.dp)) {
                            Icon(if (tk.done) Icons.Default.CheckCircle else Icons.Default.RadioButtonUnchecked, null, tint = if (tk.done) Brand else cs.onSurfaceVariant, modifier = Modifier.size(15.dp).padding(top = 1.dp))
                            Spacer(Modifier.width(7.dp))
                            Text(tk.title, color = if (tk.done) cs.onSurfaceVariant else cs.onSurface, fontSize = 13.sp, lineHeight = 17.sp)
                        }
                    }
                }
                var showAllSteps by remember { mutableStateOf(false) }
                if (live.steps.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
                        Text(
                            text = "Live Execution Steps (" + live.steps.size + ")",
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = cs.onSurfaceVariant,
                            modifier = Modifier.weight(1f)
                        )
                        if (live.steps.size > 4) {
                            Text(
                                text = if (showAllSteps) "Show recent (4)" else "Show all (" + live.steps.size + ")",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Brand,
                                modifier = Modifier.clickable { showAllSteps = !showAllSteps }
                            )
                        }
                    }
                    val visibleSteps = if (showAllSteps) live.steps else live.steps.takeLast(4)
                    StepTimeline(visibleSteps, done = false, current = true, decode = decode)
                }
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (stopping) "Wrapping up — the browser stops within a few seconds." else "You can keep typing — it reads while it works.", color = cs.onSurfaceVariant, fontSize = 11.sp, modifier = Modifier.weight(1f))
                    TextButton(onClick = onStop, enabled = !stopping, contentPadding = PaddingValues(horizontal = 8.dp)) { Icon(Icons.Default.Stop, null, modifier = Modifier.size(14.dp)); Spacer(Modifier.width(4.dp)); Text(if (stopping) "Stopping" else "Stop", fontSize = 12.sp) }
                }
            }
        }
    }
}

/** kotlin.time is fine in commonMain but a plain clock keeps this file dependency-free. */
expect fun currentTimeMillisCompat(): Long

/* ── empty, connect, error ─────────────────────────────────────────────────────────────────────── */
@Composable
private fun EmptyState(
    agentType: String,
    targetUrl: String,
    clusterConnected: Boolean,
    onSelectChip: (String) -> Unit,
    onOpenAppMap: () -> Unit,
    onOpenAppManager: () -> Unit = {}
) {
    val cs = MaterialTheme.colorScheme
    val isRecon = agentType == "recon"
    val accentColor = if (isRecon) Color(0xFFE5484D) else Brand
    val suggestions = if (isRecon) RECON_SUGGESTIONS else ASSISTANT_SUGGESTIONS
    Column(Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 8.dp)) {
        Box(Modifier.size(44.dp).clip(CircleShape).background(accentColor.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
            Icon(if (isRecon) Icons.Default.Security else Icons.Default.AutoAwesome, null, tint = accentColor, modifier = Modifier.size(22.dp))
        }
        Spacer(Modifier.height(14.dp))
        Text(if (isRecon) "Security Recon & Red Team" else "What can I do for you?", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(6.dp))
        Text(
            if (isRecon) "I am your dedicated AppSec & Red-Team auditing agent. I inspect perimeter security, instrument DOM sinks, test postMessage boundaries, audit client storage hygiene, introspect GraphQL schemas, and verify BOLA tenant isolation."
            else "I run inside your Ghost Browser with your logins. Ask a question, hand me a task, or tell me what to keep an eye on — I'll read what your watchers already gathered, run them, browse, or build what's missing.",
            color = cs.onSurfaceVariant, fontSize = 14.sp, lineHeight = 20.sp
        )
        if (isRecon) {
            Spacer(Modifier.height(14.dp))
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = cs.surface,
                border = BorderStroke(1.dp, accentColor.copy(alpha = 0.35f)),
                modifier = Modifier.fillMaxWidth().clickable { onOpenAppMap() }
            ) {
                Row(
                    Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        Modifier.size(34.dp).clip(CircleShape).background(accentColor.copy(alpha = 0.15f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Public, null, tint = accentColor, modifier = Modifier.size(18.dp))
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("Living App Map & History", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = cs.onSurface)
                            Spacer(Modifier.width(6.dp))
                            Surface(
                                shape = RoundedCornerShape(4.dp),
                                color = Color(0xFF10B981).copy(alpha = 0.15f)
                            ) {
                                Text("A+ Posture", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981), modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp))
                            }
                        }
                        Spacer(Modifier.height(2.dp))
                        Text("Active target: " + targetUrl.ifBlank { "https://target-domain.com" }, fontSize = 11.sp, color = cs.onSurfaceVariant)
                    }
                    Icon(Icons.Default.ArrowForward, null, tint = accentColor, modifier = Modifier.size(16.dp))
                }
            }
        }
        Spacer(Modifier.height(18.dp))
        Text(if (isRecon && !clusterConnected) "ON-DEVICE RECON · LOCAL BASELINE" else if (isRecon) "SUGGESTED RECON SCANS (PREFILLED FOR ACTIVE APP)" else "TRY", color = cs.onSurfaceVariant, fontSize = 10.sp, letterSpacing = 1.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(8.dp))
        val promptChips = if (isRecon && !clusterConnected) listOf(StarterPrompt(
            "On-device baseline recon", "Local ports, HTTP response, headers and observed findings. Named recon tools need a cluster.",
            "Run a focused on-device baseline security recon for https://target-domain.com"
        )) else if (isRecon) RECON_PROMPT_CHIPS else ASSISTANT_PROMPT_CHIPS
        promptChips.forEach { chip ->
            val prefilledPrompt = if (isRecon) {
                chip.prompt.replace("https://target-domain.com", targetUrl.ifBlank { "https://target-domain.com" })
            } else {
                chip.prompt
            }
            Surface(
                color = cs.surface,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.6f)),
                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp).clickable { onSelectChip(prefilledPrompt) }
            ) {
                Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(chip.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = cs.onSurface)
                        Spacer(Modifier.height(2.dp))
                        Text(chip.subtitle, fontSize = 12.sp, color = cs.onSurfaceVariant)
                    }
                    Icon(Icons.Default.ArrowForward, null, tint = accentColor, modifier = Modifier.size(16.dp))
                }
            }
        }
    }
}
@Composable
private fun ConnectCard(onConnect: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    Surface(color = cs.surface, shape = RoundedCornerShape(16.dp), border = BorderStroke(1.dp, cs.outline), modifier = Modifier.fillMaxWidth().padding(top = 20.dp)) {
        Column(Modifier.padding(16.dp)) {
            Text("Your agent lives on your Ghost Browser", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
            Spacer(Modifier.height(4.dp))
            Text("Connect this device to it once — then it browses with your logins, runs your watchers and answers here.", color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(12.dp))
            Button(onClick = onConnect, shape = RoundedCornerShape(12.dp), colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn)) { Text("Connect") }
        }
    }
}

@Composable
private fun ErrorRow(msg: String) {
    Surface(color = Color(0xFFE5484D).copy(alpha = 0.12f), shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.ErrorOutline, null, tint = Color(0xFFE5484D), modifier = Modifier.size(16.dp)); Spacer(Modifier.width(8.dp))
            Text(msg, color = MaterialTheme.colorScheme.onSurface, fontSize = 13.sp)
        }
    }
}

/* ── composer ──────────────────────────────────────────────────────────────────────────────────── */
@Composable
private fun Composer(working: Boolean, connected: Boolean, text: String, onTextChange: (String) -> Unit, onSend: (String) -> Unit) {
    val cs = MaterialTheme.colorScheme
    val border by animateColorAsState(if (working) Brand.copy(alpha = 0.6f) else cs.outline.copy(alpha = 0.5f), label = "b")
    Row(Modifier.fillMaxWidth().background(cs.surface.copy(alpha = 0.88f)).padding(10.dp), verticalAlignment = Alignment.Bottom) {
        Surface(color = cs.surfaceVariant, shape = RoundedCornerShape(22.dp), border = BorderStroke(1.dp, border), modifier = Modifier.weight(1f)) {
            BasicTextField(
                value = text,
                onValueChange = onTextChange,
                textStyle = TextStyle(color = cs.onSurface, fontSize = 15.sp),
                cursorBrush = SolidColor(Brand),
                maxLines = 5,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                decorationBox = { inner ->
                    if (text.isEmpty()) Text(if (working) "Add something while I work…" else "Ask anything, or tell me what to do…", color = cs.onSurfaceVariant, fontSize = 15.sp)
                    inner()
                }
            )
        }
        Spacer(Modifier.width(8.dp))
        val can = text.isNotBlank() && connected
        FilledIconButton(
            onClick = { if (can) onSend(text.trim()) },
            enabled = can,
            modifier = Modifier.size(46.dp),
            colors = IconButtonDefaults.filledIconButtonColors(containerColor = Brand, contentColor = BrandOn, disabledContainerColor = cs.surfaceVariant)
        ) {
            Icon(Icons.Default.ArrowUpward, "Send")
        }
    }
}

/* ── history ───────────────────────────────────────────────────────────────────────────────────── */
@Composable
private fun HistorySheet(
    chats: List<ChatSummary>,
    currentId: String?,
    initialAgent: String = "all",
    onOpen: (String) -> Unit,
    onDelete: (String) -> Unit,
    onNewWithAgent: (String) -> Unit,
    onClose: () -> Unit
) {
    val cs = MaterialTheme.colorScheme
    // Agent picker: "all" | "browser" | "recon"
    var filter by remember { mutableStateOf(if (initialAgent == "recon") "recon" else "all") }

    val filteredChats = remember(chats, filter) {
        when (filter) {
            "browser" -> chats.filter { it.agentType != "recon" }
            "recon" -> chats.filter { it.agentType == "recon" }
            else -> chats
        }
    }

    val browserCount = remember(chats) { chats.count { it.agentType != "recon" } }
    val reconCount = remember(chats) { chats.count { it.agentType == "recon" } }

    Box(Modifier.fillMaxSize().background(Color(0x99000000)).clickable { onClose() }, contentAlignment = Alignment.BottomCenter) {
        Surface(color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(20.dp, 20.dp, 0.dp, 0.dp), tonalElevation = 6.dp, modifier = Modifier.fillMaxWidth().clickable(enabled = false) {}) {
            Column(Modifier.padding(top = 10.dp, bottom = 18.dp).heightIn(max = 520.dp)) {
                Box(Modifier.align(Alignment.CenterHorizontally).width(36.dp).height(4.dp).clip(CircleShape).background(cs.outline))

                // Header with dynamic New button matching active filter
                Row(Modifier.padding(horizontal = 18.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("Chat History", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    TextButton(onClick = { onNewWithAgent(if (filter == "recon") "recon" else "browser") }) {
                        Icon(Icons.Default.Add, null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (filter == "recon") "New Recon" else "New Chat")
                    }
                }

                // Agent Picker Segmented Filter Tabs
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    // All chats filter
                    FilterChip(
                        selected = filter == "all",
                        onClick = { filter = "all" },
                        label = { Text("All (" + chats.size + ")", fontSize = 11.5.sp) },
                        modifier = Modifier.weight(1f),
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = cs.primary.copy(alpha = 0.2f),
                            selectedLabelColor = cs.primary
                        )
                    )

                    // Browser Agent filter
                    FilterChip(
                        selected = filter == "browser",
                        onClick = { filter = "browser" },
                        leadingIcon = { Icon(Icons.Default.Public, null, modifier = Modifier.size(13.dp)) },
                        label = { Text("Browser (" + browserCount + ")", fontSize = 11.5.sp) },
                        modifier = Modifier.weight(1.2f),
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = Brand.copy(alpha = 0.2f),
                            selectedLabelColor = Brand
                        )
                    )

                    // Security Recon filter
                    FilterChip(
                        selected = filter == "recon",
                        onClick = { filter = "recon" },
                        leadingIcon = { Icon(Icons.Default.Security, null, modifier = Modifier.size(13.dp)) },
                        label = { Text("Recon (" + reconCount + ")", fontSize = 11.5.sp) },
                        modifier = Modifier.weight(1.2f),
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = Color(0xFFE5484D).copy(alpha = 0.2f),
                            selectedLabelColor = Color(0xFFE5484D)
                        )
                    )
                }

                Spacer(Modifier.height(8.dp))

                if (filteredChats.isEmpty()) {
                    Box(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 24.dp), contentAlignment = Alignment.Center) {
                        Text(
                            when (filter) {
                                "recon" -> "No Security Recon chats yet.\nTap 'New Recon' to start an audit."
                                "browser" -> "No Browser Agent chats yet.\nTap 'New Chat' to start browsing."
                                else -> "No chats found."
                            },
                            color = cs.onSurfaceVariant,
                            fontSize = 13.sp,
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center
                        )
                    }
                }

                Column(Modifier.verticalScroll(rememberScrollState())) {
                    filteredChats.forEach { c ->
                        val isReconChat = c.agentType == "recon"
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable { onOpen(c.id) }
                                .background(if (c.id == currentId) (if (isReconChat) Color(0xFFE5484D).copy(alpha = 0.12f) else Brand.copy(alpha = 0.10f)) else Color.Transparent)
                                .padding(horizontal = 18.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(Modifier.weight(1f)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    if (c.running) { PulseDot(if (isReconChat) Color(0xFFE5484D) else Brand, 7); Spacer(Modifier.width(6.dp)) }
                                    Surface(
                                        color = if (isReconChat) Color(0xFFE5484D).copy(alpha = 0.18f) else Brand.copy(alpha = 0.18f),
                                        shape = RoundedCornerShape(4.dp),
                                        modifier = Modifier.padding(end = 6.dp)
                                    ) {
                                        Text(if (isReconChat) "RECON" else "BROWSER", color = if (isReconChat) Color(0xFFE5484D) else Brand, fontSize = 9.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.dp))
                                    }
                                    Text(c.title.ifBlank { if (isReconChat) "Security Recon Audit" else "New chat" }, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                Text(c.turns.toString() + " message" + (if (c.turns == 1) "" else "s") + " · " + ago(c.updatedAt), color = cs.onSurfaceVariant, fontSize = 11.sp)
                            }
                            if (!c.running) IconButton(onClick = { onDelete(c.id) }) { Icon(Icons.Default.DeleteOutline, "Delete", tint = cs.onSurfaceVariant, modifier = Modifier.size(18.dp)) }
                        }
                    }
                }
            }
        }
    }
}

private fun ago(t: Long): String {
    if (t <= 0) return ""
    val d = (currentTimeMillisCompat() - t) / 1000
    return when { d < 60 -> "just now"; d < 3600 -> "${d / 60} min ago"; d < 86400 -> "${d / 3600} h ago"; else -> "${d / 86400} d ago" }
}

@Composable
fun AgentToggleBar(ui: AssistantUi, act: AssistantActions) {
    val cs = MaterialTheme.colorScheme
    val isBrowser = ui.selectedAgent.value != "recon"
    val isRecon = ui.selectedAgent.value == "recon"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(cs.surface.copy(alpha = 0.95f))
            .padding(horizontal = 14.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Surface(
            modifier = Modifier.weight(1f).height(38.dp).clickable {
                ui.selectedAgent.value = "browser"
                val curr = ui.chat.value
                if (curr == null || curr.agentType == "recon") {
                    val browserChat = ui.chats.value.firstOrNull { it.agentType != "recon" }
                    if (browserChat != null) act.onOpen(browserChat.id) else (act.onNewWithAgent?.invoke("browser") ?: act.onNew())
                }
            },
            shape = RoundedCornerShape(10.dp),
            color = if (isBrowser) Brand else cs.surfaceVariant.copy(alpha = 0.6f),
            contentColor = if (isBrowser) BrandOn else cs.onSurfaceVariant
        ) {
            Row(modifier = Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                Icon(Icons.Default.Public, null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Browser Agent", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        }

        Surface(
            modifier = Modifier.weight(1f).height(38.dp).clickable {
                ui.selectedAgent.value = "recon"
                val curr = ui.chat.value
                if (curr == null || curr.agentType != "recon") {
                    val reconChat = ui.chats.value.firstOrNull { it.agentType == "recon" }
                    if (reconChat != null) act.onOpen(reconChat.id) else (act.onNewWithAgent?.invoke("recon") ?: act.onNew())
                }
            },
            shape = RoundedCornerShape(10.dp),
            color = if (isRecon) Color(0xFFE5484D) else cs.surfaceVariant.copy(alpha = 0.6f),
            contentColor = if (isRecon) Color.White else cs.onSurfaceVariant
        ) {
            Row(modifier = Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                Icon(Icons.Default.Security, null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Security Recon", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/* ── Target App & Living App Map Workspace ────────────────────────────────────────────────────────── */
@Composable
private fun TargetAppBar(
    targetUrl: String,
    showInput: Boolean,
    managedCount: Int,
    isCluster: Boolean,
    onToggleInput: () -> Unit,
    onChangeUrl: (String) -> Unit,
    onOpenAppManager: () -> Unit,
    onOpenAppMap: () -> Unit
) {
    val cs = MaterialTheme.colorScheme
    var tempUrl by remember(targetUrl) { mutableStateOf(targetUrl) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(cs.surface.copy(alpha = 0.95f))
            .padding(horizontal = 14.dp, vertical = 4.dp)
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = cs.surfaceVariant.copy(alpha = 0.45f),
            border = BorderStroke(1.dp, Color(0xFFE5484D).copy(alpha = 0.4f)),
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Box(
                    modifier = Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .background(Color(0xFFE5484D).copy(alpha = 0.18f)),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.Default.Security,
                        contentDescription = null,
                        tint = Color(0xFFE5484D),
                        modifier = Modifier.size(15.dp)
                    )
                }
                Spacer(Modifier.width(8.dp))
                Column(
                    modifier = Modifier.weight(1f).clickable { onOpenAppManager() }
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            "TARGET APP",
                            fontSize = 9.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.8.sp,
                            color = Color(0xFFE5484D)
                        )
                        Spacer(Modifier.width(4.dp))
                        if (isCluster) {
                            Surface(shape = RoundedCornerShape(3.dp), color = Color(0xFF10B981).copy(alpha = 0.18f)) {
                                Text("K3S CLUSTER", fontSize = 8.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981), modifier = Modifier.padding(horizontal = 3.dp, vertical = 0.dp))
                            }
                        }
                    }
                    Text(
                        targetUrl.ifBlank { "https://target-domain.com" },
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = cs.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                // Apps Management Drawer Button
                Surface(
                    onClick = onOpenAppManager,
                    shape = RoundedCornerShape(8.dp),
                    color = cs.surfaceVariant.copy(alpha = 0.65f),
                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f))
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            Icons.Default.Tune,
                            contentDescription = "Manage Apps",
                            tint = cs.onSurface,
                            modifier = Modifier.size(12.dp)
                        )
                        Spacer(Modifier.width(3.dp))
                        Text(
                            "Apps ($managedCount)",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = cs.onSurface
                        )
                    }
                }

                Spacer(Modifier.width(4.dp))

                // Living App Map Button
                Surface(
                    onClick = onOpenAppMap,
                    shape = RoundedCornerShape(8.dp),
                    color = Color(0xFFE5484D).copy(alpha = 0.15f),
                    border = BorderStroke(1.dp, Color(0xFFE5484D).copy(alpha = 0.6f))
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            Icons.Default.Public,
                            contentDescription = null,
                            tint = Color(0xFFE5484D),
                            modifier = Modifier.size(13.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            "App Map",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            color = Color(0xFFE5484D)
                        )
                    }
                }
            }
        }

        if (showInput) {
            Spacer(Modifier.height(6.dp))
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = cs.surface,
                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.5f)),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(Modifier.padding(10.dp)) {
                    Text(
                        "Set Target App URL (auto-prefilled in all recon prompts & workspace)",
                        fontSize = 11.sp,
                        color = cs.onSurfaceVariant
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = cs.surfaceVariant.copy(alpha = 0.4f),
                            border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                            modifier = Modifier.weight(1f).height(38.dp)
                        ) {
                            Box(
                                modifier = Modifier.fillMaxSize().padding(horizontal = 10.dp),
                                contentAlignment = Alignment.CenterStart
                            ) {
                                if (tempUrl.isBlank()) {
                                    Text("https://example.com", fontSize = 13.sp, color = cs.onSurfaceVariant.copy(alpha = 0.5f))
                                }
                                BasicTextField(
                                    value = tempUrl,
                                    onValueChange = { tempUrl = it },
                                    textStyle = TextStyle(fontSize = 13.sp, color = cs.onSurface, fontWeight = FontWeight.Medium),
                                    singleLine = true,
                                    cursorBrush = SolidColor(Color(0xFFE5484D)),
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                        Spacer(Modifier.width(8.dp))
                        Button(
                            onClick = {
                                var cleaned = tempUrl.trim()
                                if (cleaned.isNotBlank() && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
                                    cleaned = "https://$cleaned"
                                }
                                onChangeUrl(cleaned)
                                onToggleInput()
                            },
                            shape = RoundedCornerShape(8.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFE5484D), contentColor = Color.White),
                            modifier = Modifier.height(38.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp)
                        ) {
                            Text("Set App", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }
    }
}

enum class AuditVectorStatus {
    SAFE,       // Verified clean & hardened
    UNSAFE,     // Vulnerability or exposure detected
    PENDING     // Not run yet for this application
}

data class AuditVectorItem(
    val id: String,
    val name: String,
    val category: String,
    val status: AuditVectorStatus,
    val summary: String,
    val cwe: String = "",
    val evidence: List<String> = emptyList(),
    val prompt: String = "",
    val testedAt: String = ""
)

data class ParsedAppMap(
    val domain: String,
    val postureGrade: String,
    val postureScore: Int,
    val exploitabilityGrade: String,
    val exploitabilityScore: Int,
    val subdomains: List<String>,
    val ports: List<String>,
    val routes: List<String>,
    val findings: List<Triple<String, String, Color>>,
    val historyRuns: List<Pair<String, String>>,
    val perimeterNotes: List<String>,
    val vectors: List<AuditVectorItem> = emptyList(),
    val completedVectorsCount: Int = 0,
    val safeVectorsCount: Int = 0,
    val unsafeVectorsCount: Int = 0,
    val pendingVectorsCount: Int = 0,
    val totalVectors: Int = 14,
    val probedEndpoints: List<ProbedEndpointItem> = emptyList()
)

fun encodeManagedApps(apps: List<ManagedAppTarget>): String {
    return apps.joinToString(";;;") { app ->
        "${app.id}|||${app.name}|||${app.url}|||${app.isCluster}|||${app.postureGrade}|||${app.postureScore}|||${app.subdomainsCount}|||${app.category}|||${app.description}|||${app.profile}|||${app.sourceEvidenceId}|||${app.sourceCidr}"
    }
}

fun decodeManagedApps(data: String): List<ManagedAppTarget> {
    if (data.isBlank()) return DEFAULT_MANAGED_APPS
    return try {
        val list = mutableListOf<ManagedAppTarget>()
        val entries = data.split(";;;")
        for (entry in entries) {
            val parts = entry.split("|||")
            if (parts.size >= 3) {
                list.add(ManagedAppTarget(
                    id = parts[0],
                    name = parts[1],
                    url = parts[2],
                    isCluster = parts.getOrNull(3)?.toBooleanStrictOrNull() ?: false,
                    postureGrade = parts.getOrNull(4) ?: "Not assessed",
                    postureScore = parts.getOrNull(5)?.toIntOrNull() ?: -1,
                    subdomainsCount = parts.getOrNull(6)?.toIntOrNull() ?: 1,
                    category = parts.getOrNull(7) ?: "Platform App",
                    description = parts.getOrNull(8) ?: "",
                    profile = parts.getOrNull(9) ?: "default",
                    sourceEvidenceId = parts.getOrNull(10)?.toLongOrNull() ?: -1L,
                    sourceCidr = parts.getOrNull(11) ?: ""
                ))
            }
        }
        if (list.isEmpty()) DEFAULT_MANAGED_APPS else list
    } catch (e: Exception) {
        DEFAULT_MANAGED_APPS
    }
}

fun encodeVectors(
    vectors: List<AuditVectorItem>,
    subdomains: List<String>,
    ports: List<String>,
    routes: List<String>,
    probedEndpoints: List<ProbedEndpointItem> = emptyList()
): String {
    val vData = vectors.filter { it.status != AuditVectorStatus.PENDING }.joinToString("###") { v ->
        val ev = v.evidence.joinToString(";;")
        "${v.id}|${v.status.name}|${v.summary}|${v.cwe}|$ev"
    }
    val subs = subdomains.joinToString(",")
    val pts = ports.joinToString(";;")
    val rts = routes.joinToString(",")
    val probed = probedEndpoints.joinToString("###") { ep ->
        val safeFinding = ep.finding.replace("|", "/").replace("###", " ")
        val safeSnippet = ep.snippet.replace("|", "/").replace("###", " ")
        "${ep.path}|${ep.method}|${ep.source}|${ep.status}|${ep.securityStatus}|$safeFinding|$safeSnippet"
    }
    return "$vData@@@$subs@@@$pts@@@$rts@@@$probed"
}

fun decodeVectorsInto(
    encoded: String,
    vectorMap: MutableMap<String, AuditVectorItem>,
    subdomainsSet: MutableSet<String>,
    portsSet: MutableSet<String>,
    routesSet: MutableSet<String>,
    probedEndpointsList: MutableList<ProbedEndpointItem> = mutableListOf()
) {
    if (encoded.isBlank()) return
    val parts = encoded.split("@@@")
    val vectorPart = parts.getOrNull(0) ?: ""
    val subsPart = parts.getOrNull(1) ?: ""
    val portsPart = parts.getOrNull(2) ?: ""
    val routesPart = parts.getOrNull(3) ?: ""

    if (vectorPart.isNotBlank()) {
        vectorPart.split("###").forEach { item ->
            val vParts = item.split("|")
            if (vParts.size >= 3) {
                val id = vParts[0]
                val statusStr = vParts[1]
                val summary = vParts[2]
                val cwe = if (vParts.size > 3) vParts[3] else ""
                val ev = if (vParts.size > 4 && vParts[4].isNotBlank()) vParts[4].split(";;") else emptyList()
                val existing = vectorMap[id]
                if (existing != null) {
                    val stat = try { AuditVectorStatus.valueOf(statusStr) } catch (e: Exception) { AuditVectorStatus.SAFE }
                    vectorMap[id] = existing.copy(
                        status = stat,
                        summary = summary.ifBlank { existing.summary },
                        cwe = cwe.ifBlank { existing.cwe },
                        evidence = if (ev.isNotEmpty()) ev else existing.evidence
                    )
                }
            }
        }
    }
    if (subsPart.isNotBlank()) {
        subsPart.split(",").map { it.trim() }.filter { it.isNotBlank() }.forEach { subdomainsSet.add(it) }
    }
    if (portsPart.isNotBlank()) {
        portsPart.split(";;").map { it.trim() }.filter { it.isNotBlank() }.forEach { portsSet.add(it) }
    }
    if (routesPart.isNotBlank()) {
        routesPart.split(",").map { it.trim() }.filter { it.isNotBlank() }.forEach { routesSet.add(it) }
    }
    val probedPart = parts.getOrNull(4) ?: ""
    if (probedPart.isNotBlank()) {
        probedPart.split("###").forEach { item ->
            val pParts = item.split("|")
            if (pParts.size >= 4) {
                val path = pParts[0]
                val method = pParts.getOrNull(1) ?: "GET"
                val source = pParts.getOrNull(2) ?: "frontend_bundle"
                val status = pParts.getOrNull(3)?.toIntOrNull() ?: 200
                val secStatus = pParts.getOrNull(4) ?: "PUBLIC"
                val finding = pParts.getOrNull(5) ?: ""
                val snippet = pParts.getOrNull(6) ?: ""
                if (path.isNotBlank() && probedEndpointsList.none { it.path == path }) {
                    probedEndpointsList.add(ProbedEndpointItem(path, method, source, status, secStatus, finding, snippet))
                }
            }
        }
    }
}

fun parseAppMapFromChat(targetUrl: String, turns: List<AssistantTurn>): ParsedAppMap {
    val clean = targetUrl.replace("https://", "").replace("http://", "").substringBefore("/").substringBefore(":").lowercase()
    val domain = clean.ifBlank { "target-domain.com" }

    var postureGrade = "Not assessed"
    var postureScore = -1
    var exploitabilityGrade = "Not assessed"
    var exploitabilityScore = -1

    val subdomainsSet = mutableSetOf<String>()

    val portsSet = mutableSetOf<String>()
    val routesSet = mutableSetOf<String>()
    val findingsList = mutableListOf<Triple<String, String, Color>>()
    val historyList = mutableListOf<Pair<String, String>>()
    val perimeterList = mutableListOf<String>()
    val probedEndpointsList = mutableListOf<ProbedEndpointItem>()

    // Standard Enterprise Audit Vectors definition
    val vectorMap = mutableMapOf<String, AuditVectorItem>(
        "deep_spider" to AuditVectorItem(
            id = "deep_spider",
            name = "Enterprise Deep Spidering & App Surface Map",
            category = "Topology & Surface",
            status = AuditVectorStatus.PENDING,
            summary = "Autonomous 4-stage headless crawl: client-side SPA routes, Fetch/XHR intercept, input forms & parameters",
            cwe = "CWE-200 / CWE-538",
            prompt = "Execute Enterprise Deep Spidering & Attack Surface Mapping on https://$domain using gb_pipeline_deep_spider"
        ),
        "recon_perimeter" to AuditVectorItem(
            id = "recon_perimeter",
            name = "Perimeter, DNS & IP Topology",
            category = "Network & DNS",
            status = AuditVectorStatus.PENDING,
            summary = "Autonomous 6-point perimeter, reverse PTR, and DNS posture assessment",
            prompt = "Perform a state-of-the-art 6-point defensive reconnaissance and AppSec audit on https://$domain"
        ),
        "ports_services" to AuditVectorItem(
            id = "ports_services",
            name = "Open Ports & Daemon Version Banners",
            category = "Network & Perimeter",
            status = AuditVectorStatus.PENDING,
            summary = "SYN/TCP port mapping and daemon software banner identification",
            prompt = "Scan open ports and grab service daemon version banners on https://$domain"
        ),
        "tls_health" to AuditVectorItem(
            id = "tls_health",
            name = "TLS 1.3 & Cryptographic Posture",
            category = "Cryptography & Transport",
            status = AuditVectorStatus.PENDING,
            summary = "TLS negotiation, cipher suite hardness, and certificate chain validity",
            prompt = "Verify TLS 1.3 handshake, cipher suite strength, and certificate chain on https://$domain"
        ),
        "business_logic" to AuditVectorItem(
            id = "business_logic",
            name = "Autonomous Business Logic & Pricing Tampering",
            category = "Business Logic & State",
            status = AuditVectorStatus.PENDING,
            summary = "Negative amount mutations, price tampering, cart manipulation, and fulfillment bypass",
            cwe = "CWE-840 / CWE-602",
            prompt = "Audit https://$domain for Autonomous Business Logic, Pricing & State Tampering using gb_audit_business_logic"
        ),
        "http_smuggling" to AuditVectorItem(
            id = "http_smuggling",
            name = "HTTP Request Smuggling (CL.TE / TE.CL)",
            category = "Protocol & Gateway",
            status = AuditVectorStatus.PENDING,
            summary = "Frontend/backend desynchronization, HTTP/2 downgrading, and header reflection",
            cwe = "CWE-444",
            prompt = "Audit https://$domain for HTTP Request Smuggling and frontend/backend desync using gb_audit_http_smuggling"
        ),
        "polyglot_ssti" to AuditVectorItem(
            id = "polyglot_ssti",
            name = "Polyglot SSTI Code Execution",
            category = "Injection & Payloads",
            status = AuditVectorStatus.PENDING,
            summary = "Multi-engine (Jinja2, Twig, Mako, ERB) polyglot expression injection probes",
            cwe = "CWE-1336",
            prompt = "Audit https://$domain for Server-Side Template Injection using gb_audit_polyglot_ssti"
        ),
        "prototype_pollution" to AuditVectorItem(
            id = "prototype_pollution",
            name = "AST Prototype Pollution Gadgets",
            category = "Client-Side & AST",
            status = AuditVectorStatus.PENDING,
            summary = "Object.prototype and constructor gadget chain reachability in client/node parsers",
            cwe = "CWE-1321",
            prompt = "Audit https://$domain for AST prototype pollution gadgets using gb_audit_prototype_gadgets"
        ),
        "auth_matrix" to AuditVectorItem(
            id = "auth_matrix",
            name = "BOLA / IDOR Authorization Matrix",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Multi-tenant object-level authorization, path traversal, and privilege escalation",
            cwe = "CWE-639 / CWE-284",
            prompt = "Perform an autonomous authorization matrix and BOLA audit on https://$domain using gb_audit_auth_matrix"
        ),
        "canary_ssrf" to AuditVectorItem(
            id = "canary_ssrf",
            name = "Blind SSRF & Canary Reflection",
            category = "OOB & Callback",
            status = AuditVectorStatus.PENDING,
            summary = "Ephemeral canary injection for out-of-band network callbacks and parameter reflection",
            cwe = "CWE-918 / CWE-79",
            prompt = "Audit https://$domain for blind SSRF and input reflection using gb_audit_canary_reflection"
        ),
        "sqli_timing" to AuditVectorItem(
            id = "sqli_timing",
            name = "Blind SQLi Differential Timing",
            category = "Injection & Database",
            status = AuditVectorStatus.PENDING,
            summary = "Statistical timing differential analysis across query parameters and search forms",
            cwe = "CWE-89",
            prompt = "Audit https://$domain for blind SQL injection using statistical timing differentials with gb_audit_sqli_timing"
        ),
        "cloud_metadata" to AuditVectorItem(
            id = "cloud_metadata",
            name = "Cloud Metadata Exfiltration (AWS/GCP/K8s)",
            category = "Cloud & Infrastructure",
            status = AuditVectorStatus.PENDING,
            summary = "Probing IMDSv1/v2, GCP internal metadata, and Kubernetes etcd/API service endpoints",
            cwe = "CWE-918",
            prompt = "Probe https://$domain for cloud metadata exfiltration (AWS, GCP, Azure, K8s) using gb_audit_cloud_metadata"
        ),
        "storage_jwt" to AuditVectorItem(
            id = "storage_jwt",
            name = "Client Storage & JWT Security",
            category = "Client & Session",
            status = AuditVectorStatus.PENDING,
            summary = "LocalStorage/sessionStorage token exposure, JWT algorithm 'none' downgrade, and key confusion",
            cwe = "CWE-384 / CWE-1270",
            prompt = "Audit https://$domain for client-side storage leaks and JWT signature downgrade with gb_audit_storage"
        ),
        "subdomain_takeover" to AuditVectorItem(
            id = "subdomain_takeover",
            name = "Subdomain Takeover & CNAME Dangling",
            category = "DNS & Infrastructure",
            status = AuditVectorStatus.PENDING,
            summary = "CNAME DNS dangling records pointing to unclaimed S3, GitHub Pages, or Azure buckets",
            cwe = "CWE-284",
            prompt = "Audit https://$domain for dangling CNAME DNS records and subdomain takeover with gb_audit_subdomain_takeover"
        ),
        "spa_routes" to AuditVectorItem(
            id = "spa_routes",
            name = "SPA Route Spidering & Sensitive Paths",
            category = "Surface & Enumeration",
            status = AuditVectorStatus.PENDING,
            summary = "Client-side SPA hash routes, admin consoles, .env, .git, and OpenAPI schemas",
            cwe = "CWE-200 / CWE-538",
            prompt = "Map all client-side SPA routes and probe sensitive endpoints on https://$domain with gb_audit_semantic_surface"
        ),
        // 2026-12-27: the full scan and chain catalogue surfaced in the App Map (every gb_audit_* tool and the chain correlator).
        "http_headers" to AuditVectorItem(
            id = "http_headers",
            name = "HTTP Security Headers & CORS",
            category = "Transport & Headers",
            status = AuditVectorStatus.PENDING,
            summary = "HTTP Security Headers & CORS",
            cwe = "CWE-693",
            prompt = "Audit HTTP security headers, verb tampering and CORS on https://$domain with gb_audit_http_headers"
        ),
        "policy_quality" to AuditVectorItem(
            id = "policy_quality",
            name = "CSP, Permissions-Policy & COOP/COEP Quality",
            category = "Transport & Headers",
            status = AuditVectorStatus.PENDING,
            summary = "CSP, Permissions-Policy & COOP/COEP Quality",
            cwe = "CWE-693",
            prompt = "Audit what the CSP, Permissions-Policy and COOP/COEP headers actually allow on https://$domain with gb_audit_policy_quality"
        ),
        "cookie_isolation" to AuditVectorItem(
            id = "cookie_isolation",
            name = "Cookie Scope & Isolation",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Cookie Scope & Isolation",
            cwe = "CWE-1275",
            prompt = "Audit cookie Domain scope, SameSite and __Host- prefixes on https://$domain with gb_audit_cookie_isolation"
        ),
        "session_randomness" to AuditVectorItem(
            id = "session_randomness",
            name = "Session Token Randomness",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Session Token Randomness",
            cwe = "CWE-330",
            prompt = "Request https://$domain several times without cookies and judge the session identifier randomness with gb_audit_token_randomness"
        ),
        "token_hygiene" to AuditVectorItem(
            id = "token_hygiene",
            name = "JWT Hygiene & Web Storage",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "JWT Hygiene & Web Storage",
            cwe = "CWE-522",
            prompt = "Audit JWT expiry, algorithm and token storage hygiene on https://$domain with gb_audit_token_hygiene"
        ),
        "jwt_key_confusion" to AuditVectorItem(
            id = "jwt_key_confusion",
            name = "JWT Algorithm / Key Confusion",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "JWT Algorithm / Key Confusion",
            cwe = "CWE-347",
            prompt = "Audit https://$domain for JWT alg-none and RS256-to-HS256 key confusion using the published JWKS with gb_audit_jwt_key_confusion"
        ),
        "oauth_oidc" to AuditVectorItem(
            id = "oauth_oidc",
            name = "OAuth 2.0 / OpenID Connect Flow",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "OAuth 2.0 / OpenID Connect Flow",
            cwe = "CWE-345",
            prompt = "Audit the OAuth/OIDC discovery and PKCE/redirect handling of https://$domain with gb_audit_oidc and gb_audit_oauth_pkce"
        ),
        "session_lifecycle" to AuditVectorItem(
            id = "session_lifecycle",
            name = "Session Fixation & Logout (needs a test account)",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Session Fixation & Logout (needs a test account)",
            cwe = "CWE-384",
            prompt = "Audit session renewal at sign-in and session invalidation at logout on https://$domain with a TEST account using gb_audit_session_lifecycle (ask the owner for the test login)"
        ),
        "refresh_tokens" to AuditVectorItem(
            id = "refresh_tokens",
            name = "Refresh Token Rotation & Reuse (needs a test account)",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Refresh Token Rotation & Reuse (needs a test account)",
            cwe = "CWE-613",
            prompt = "Audit refresh-token rotation and reuse detection on https://$domain with a TEST account refresh token using gb_audit_refresh_tokens (ask the owner for it)"
        ),
        "account_enumeration" to AuditVectorItem(
            id = "account_enumeration",
            name = "Account Enumeration",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Account Enumeration",
            cwe = "CWE-204",
            prompt = "Audit login, signup and reset forms on https://$domain for account enumeration with gb_audit_enumeration (ask the owner for one test address that exists)"
        ),
        "password_reset" to AuditVectorItem(
            id = "password_reset",
            name = "Password Reset Flow (needs a test account)",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Password Reset Flow (needs a test account)",
            cwe = "CWE-640",
            prompt = "Audit the password-reset flow of https://$domain for Host-header poisoning, token-in-response and guessable tokens with gb_audit_password_reset (ask the owner for a test account)"
        ),
        "csrf" to AuditVectorItem(
            id = "csrf",
            name = "CSRF on State-Changing Actions (needs a test account)",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "CSRF on State-Changing Actions (needs a test account)",
            cwe = "CWE-352",
            prompt = "Audit https://$domain for missing CSRF token / Origin checks on a HARMLESS no-op action with gb_audit_csrf (ask the owner for a test account and a safe no-op action)"
        ),
        "webauthn" to AuditVectorItem(
            id = "webauthn",
            name = "Passkey / WebAuthn Configuration",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Passkey / WebAuthn Configuration",
            cwe = "CWE-346",
            prompt = "Audit the passkey related-origins and endpoints of https://$domain with gb_audit_webauthn"
        ),
        "dual_tenant" to AuditVectorItem(
            id = "dual_tenant",
            name = "Cross-Tenant Isolation (needs two test accounts)",
            category = "Access Control & Auth",
            status = AuditVectorStatus.PENDING,
            summary = "Cross-Tenant Isolation (needs two test accounts)",
            cwe = "CWE-639",
            prompt = "Audit cross-tenant object isolation on https://$domain with TWO TEST accounts using gb_audit_dual_tenant (ask the owner for both logins and account A's own object ids)"
        ),
        "path_traversal" to AuditVectorItem(
            id = "path_traversal",
            name = "Path Traversal on File Endpoints",
            category = "Injection & Payloads",
            status = AuditVectorStatus.PENDING,
            summary = "Path Traversal on File Endpoints",
            cwe = "CWE-22",
            prompt = "Audit download/file endpoints on https://$domain for path traversal to a benign marker with gb_audit_path_traversal"
        ),
        "second_order" to AuditVectorItem(
            id = "second_order",
            name = "Second-Order Stored Injection",
            category = "Injection & Payloads",
            status = AuditVectorStatus.PENDING,
            summary = "Second-Order Stored Injection",
            cwe = "CWE-79",
            prompt = "Audit https://$domain for second-order stored injection (write in one place, rendered in another) with gb_audit_second_order"
        ),
        "mass_assignment" to AuditVectorItem(
            id = "mass_assignment",
            name = "Mass Assignment & Privilege Fields",
            category = "Injection & Payloads",
            status = AuditVectorStatus.PENDING,
            summary = "Mass Assignment & Privilege Fields",
            cwe = "CWE-915",
            prompt = "Audit state-changing endpoints on https://$domain for mass assignment of role/isAdmin/credits with gb_audit_mass_assignment"
        ),
        "uploads" to AuditVectorItem(
            id = "uploads",
            name = "Upload Pipeline Safety (needs a test account)",
            category = "Injection & Payloads",
            status = AuditVectorStatus.PENDING,
            summary = "Upload Pipeline Safety (needs a test account)",
            cwe = "CWE-434",
            prompt = "Audit the upload pipeline of https://$domain with inert test files using gb_audit_uploads (ask the owner for a test account that can upload)"
        ),
        "api_versions" to AuditVectorItem(
            id = "api_versions",
            name = "API Version Downgrade",
            category = "API & GraphQL",
            status = AuditVectorStatus.PENDING,
            summary = "API Version Downgrade",
            cwe = "CWE-284",
            prompt = "Audit whether older API versions on https://$domain answer without the current version's login with gb_audit_api_versions"
        ),
        "graphql" to AuditVectorItem(
            id = "graphql",
            name = "GraphQL Introspection, Depth & Batching",
            category = "API & GraphQL",
            status = AuditVectorStatus.PENDING,
            summary = "GraphQL Introspection, Depth & Batching",
            cwe = "CWE-770",
            prompt = "Audit GraphQL introspection, query depth and batching amplification on https://$domain with gb_audit_graphql_resilience and gb_audit_graphql_batch"
        ),
        "openapi_fuzz" to AuditVectorItem(
            id = "openapi_fuzz",
            name = "OpenAPI / Swagger Contract Fuzzing",
            category = "API & GraphQL",
            status = AuditVectorStatus.PENDING,
            summary = "OpenAPI / Swagger Contract Fuzzing",
            cwe = "CWE-20",
            prompt = "Audit a published OpenAPI/Swagger schema on https://$domain and fuzz its endpoints with gb_audit_openapi_fuzz"
        ),
        "web_cache" to AuditVectorItem(
            id = "web_cache",
            name = "Web Cache Deception & Poisoning",
            category = "Protocol & Gateway",
            status = AuditVectorStatus.PENDING,
            summary = "Web Cache Deception & Poisoning",
            cwe = "CWE-525",
            prompt = "Audit https://$domain for web cache deception and cache poisoning with gb_audit_web_cache"
        ),
        "cswsh" to AuditVectorItem(
            id = "cswsh",
            name = "Cross-Site WebSocket Hijacking",
            category = "Protocol & Gateway",
            status = AuditVectorStatus.PENDING,
            summary = "Cross-Site WebSocket Hijacking",
            cwe = "CWE-1385",
            prompt = "Audit WebSocket upgrade Origin checks on https://$domain with gb_audit_cswsh"
        ),
        "sse" to AuditVectorItem(
            id = "sse",
            name = "Server-Sent Event Stream Authorization",
            category = "Protocol & Gateway",
            status = AuditVectorStatus.PENDING,
            summary = "Server-Sent Event Stream Authorization",
            cwe = "CWE-306",
            prompt = "Find the event streams https://$domain opens (gb_audit_browser_behavior) then check they require a login with gb_audit_sse"
        ),
        "dom_sinks" to AuditVectorItem(
            id = "dom_sinks",
            name = "DOM XSS Sinks & Web Storage",
            category = "Client-Side & AST",
            status = AuditVectorStatus.PENDING,
            summary = "DOM XSS Sinks & Web Storage",
            cwe = "CWE-79",
            prompt = "Audit the live DOM of https://$domain for dangerous sinks and token storage with gb_audit_dom_sinks"
        ),
        "postmessage" to AuditVectorItem(
            id = "postmessage",
            name = "postMessage Trust Boundaries",
            category = "Client-Side & AST",
            status = AuditVectorStatus.PENDING,
            summary = "postMessage Trust Boundaries",
            cwe = "CWE-346",
            prompt = "Audit window.postMessage handlers and origin checks on https://$domain with gb_audit_postmessage"
        ),
        "known_libs" to AuditVectorItem(
            id = "known_libs",
            name = "Known-Vulnerable JS Libraries",
            category = "Client-Side & AST",
            status = AuditVectorStatus.PENDING,
            summary = "Known-Vulnerable JS Libraries",
            cwe = "CWE-1104",
            prompt = "Read the client-side library versions on https://$domain and flag known-vulnerable ones with gb_audit_known_libs"
        ),
        "browser_behavior" to AuditVectorItem(
            id = "browser_behavior",
            name = "In-Browser Behaviour (local net, SW, WebRTC, downloads)",
            category = "Client-Side & AST",
            status = AuditVectorStatus.PENDING,
            summary = "In-Browser Behaviour (local net, SW, WebRTC, downloads)",
            cwe = "CWE-918",
            prompt = "Open https://$domain in a throwaway session and watch for local-network requests, service workers, WebRTC and auto-downloads with gb_audit_browser_behavior"
        ),
        "dependency_confusion" to AuditVectorItem(
            id = "dependency_confusion",
            name = "Dependency Confusion (code audit folder)",
            category = "Supply Chain",
            status = AuditVectorStatus.PENDING,
            summary = "Dependency Confusion (code audit folder)",
            cwe = "CWE-427",
            prompt = "Scan a project placed in the code-audit folder for unclaimed internal package names with gb_audit_dependency_confusion"
        ),
        "concurrency" to AuditVectorItem(
            id = "concurrency",
            name = "Race Conditions & Idempotency",
            category = "Business Logic & State",
            status = AuditVectorStatus.PENDING,
            summary = "Race Conditions & Idempotency",
            cwe = "CWE-362",
            prompt = "Audit a state-changing endpoint on https://$domain for race conditions and missing idempotency with gb_audit_concurrency"
        ),
        "throttling" to AuditVectorItem(
            id = "throttling",
            name = "Rate Limiting & Throttling",
            category = "Business Logic & State",
            status = AuditVectorStatus.PENDING,
            summary = "Rate Limiting & Throttling",
            cwe = "CWE-799",
            prompt = "Audit a sensitive endpoint on https://$domain for missing rate limiting with gb_audit_throttling"
        ),
        "cve_verification" to AuditVectorItem(
            id = "cve_verification",
            name = "Non-Destructive CVE Verification",
            category = "Network & Perimeter",
            status = AuditVectorStatus.PENDING,
            summary = "Non-Destructive CVE Verification",
            cwe = "CWE-1395",
            prompt = "Verify CVEs on https://$domain non-destructively (behavioural, harmless canary) with gb_audit_cve_verification"
        ),
        "secret_exposure" to AuditVectorItem(
            id = "secret_exposure",
            name = "Exposed Secrets in Bundles & Config",
            category = "Data & Privacy",
            status = AuditVectorStatus.PENDING,
            summary = "Exposed Secrets in Bundles & Config",
            cwe = "CWE-312",
            prompt = "Scan https://$domain client bundles and exposed config for leaked secrets with gb_audit_vibe_security"
        ),
        "data_retention" to AuditVectorItem(
            id = "data_retention",
            name = "Data Kept After Deletion (needs a test account)",
            category = "Data & Privacy",
            status = AuditVectorStatus.PENDING,
            summary = "Data Kept After Deletion (needs a test account)",
            cwe = "CWE-212",
            prompt = "Audit whether https://$domain keeps data after account deletion with a TEST account using gb_audit_data_retention (ask the owner to allow deleting the test account)"
        ),
        "prompt_injection" to AuditVectorItem(
            id = "prompt_injection",
            name = "AI Feature Prompt Injection (the app's own AI)",
            category = "AI & Agents",
            status = AuditVectorStatus.PENDING,
            summary = "AI Feature Prompt Injection (the app's own AI)",
            cwe = "CWE-74",
            prompt = "Test the app's own AI feature on https://$domain for prompt injection with gb_prompt_injection_probes then judge with gb_prompt_injection_judge"
        ),
        "attack_chains" to AuditVectorItem(
            id = "attack_chains",
            name = "Attack-Chain Correlation (combine all findings)",
            category = "Correlation & Chains",
            status = AuditVectorStatus.PENDING,
            summary = "Attack-Chain Correlation (combine all findings)",
            cwe = "CWE-284",
            prompt = "Correlate every finding kept for https://$domain into attack chains with gb_attack_chains, then propose containment and verify fixes with gb_verify_fix"
        ),
    )



    // Older cached vectors can contain inferred or fabricated evidence; do not reuse them.

    // Process chat turns and steps STRICTLY SCOPED to this domain
    for (turn in turns) {
        val tText = turn.text
        val tDetails = turn.details
        val combinedTurn = tText + " " + tDetails

        // Check if turn references this domain
        val relatesToDomain = combinedTurn.contains(domain, ignoreCase = true) ||
                              turn.steps.any { it.args.contains(domain, ignoreCase = true) || it.text.contains(domain, ignoreCase = true) || it.label.contains(domain, ignoreCase = true) }

        if (!relatesToDomain && turn.role == "assistant") continue

        // Process steps
        for (s in turn.steps) {
            val sArgs = s.args.lowercase()
            val sText = s.text.lowercase()
            val sLabel = s.label.lowercase()
            val isStepForDomain = sArgs.contains(domain) || sText.contains(domain) || sLabel.contains(domain)
            if (!isStepForDomain && !combinedTurn.contains(domain, ignoreCase = true)) continue

            val txt = s.text

            // 1. Subdomains
            val subRegex = Regex("\\b([a-zA-Z0-9_-]+\\.)+" + Regex.escape(domain) + "\\b", RegexOption.IGNORE_CASE)
            subRegex.findAll(txt).forEach { m ->
                val found = m.value.trim().lowercase().removePrefix("https://").removePrefix("http://")
                if (found.isNotEmpty() && !found.startsWith(".") && found.endsWith(domain)) {
                    subdomainsSet.add(found)
                }
            }

            // 2. Open Ports
            if (s.name == "gb_recon" || s.name == "gb_audit_service_banners" || txt.contains("port", ignoreCase = true)) {
                val portRegex = Regex("(?:port|ports|open ports?)\\s*:?\\s*(\\d+(?:,\\s*\\d+)*)", RegexOption.IGNORE_CASE)
                portRegex.findAll(txt).forEach { m ->
                    m.groupValues[1].split(",").forEach { p ->
                        val num = p.trim().toIntOrNull()
                        if (num != null && num in 1..65535) {
                            val bannerDesc = "Port " + num + "/TCP"
                            portsSet.removeAll { it.startsWith("Port " + num + "/") }
                            portsSet.add(bannerDesc)
                        }
                    }
                }
            }

            // 4. Probed API & Frontend Endpoints
            if (s.name == "gb_pipeline_deep_spider" || s.name == "gb_audit_auth_matrix" || s.name == "gb_audit_sensitive_paths" || txt.contains("probed", ignoreCase = true) || txt.contains("endpoint", ignoreCase = true)) {
                val epRegex = Regex("(?:GET|POST|PUT|DELETE|OPTIONS)\\s+([/][a-zA-Z0-9_./-]+)\\s*(?:->|:)?\\s*(\\d{3})?\\s*(?:\\[([A-Z0-9_]+)\\])?", RegexOption.IGNORE_CASE)
                epRegex.findAll(txt).forEach { m ->
                    val p = m.groupValues[1]
                    val st = m.groupValues[2].toIntOrNull() ?: return@forEach
                    val sec = m.groupValues[3].ifBlank { "UNKNOWN" }
                    if (p.length > 2 && probedEndpointsList.none { it.path == p }) {
                        probedEndpointsList.add(ProbedEndpointItem(path = p, status = st, securityStatus = sec, source = "deep_spider_probe", finding = "Probed response HTTP $st ($sec)"))
                    }
                }
            }

            // 3. SPA Client Routes
            if (s.name == "gb_audit_semantic_surface" || s.name == "gb_audit_sensitive_paths" || s.name == "gb_browser_navigate") {
                val routeRegex = Regex("(?:/(?:api|admin|dashboard|login|auth|checkout|cart|settings|billing|profile|users|robots|config)[a-zA-Z0-9_/-]*)")
                routeRegex.findAll(txt).forEach { m ->
                    val r = m.value.trim()
                    if (r.length > 2 && !r.contains("..")) routesSet.add(r)
                }
            }
        }

        // Free-form chat and tool names alone do not establish an audit result.

        // Record history runs
        if (turn.role == "assistant") {
            val firstLine = tText.lines().firstOrNull { it.isNotBlank() } ?: "Reconnaissance Audit"
            val title = firstLine.removePrefix("#").removePrefix("**").removeSuffix("**").trim()
            val summary = if (tText.length > 140) tText.substring(0, 140) + "..." else tText
            historyList.add(title to summary)
        }
    }

    if (perimeterList.isEmpty()) {
        perimeterList.add("Apex Domain: " + domain)
        perimeterList.add("Run 6-Point Recon Suite to audit TLS, DNS, and IP posture.")
    }

    val vectorsList = vectorMap.values.toList()
    val completedCount = vectorsList.count { it.status != AuditVectorStatus.PENDING }
    val safeCount = vectorsList.count { it.status == AuditVectorStatus.SAFE }
    val unsafeCount = vectorsList.count { it.status == AuditVectorStatus.UNSAFE }
    val pendingCount = vectorsList.count { it.status == AuditVectorStatus.PENDING }

    return ParsedAppMap(
        domain = domain,
        postureGrade = postureGrade,
        postureScore = postureScore,
        exploitabilityGrade = exploitabilityGrade,
        exploitabilityScore = exploitabilityScore,
        subdomains = subdomainsSet.toList(),
        ports = portsSet.toList(),
        routes = routesSet.toList(),
        findings = findingsList.distinctBy { it.first },
        historyRuns = historyList,
        perimeterNotes = perimeterList.distinct(),
        vectors = vectorsList,
        completedVectorsCount = completedCount,
        safeVectorsCount = safeCount,
        unsafeVectorsCount = unsafeCount,
        pendingVectorsCount = pendingCount,
        totalVectors = vectorsList.size,
        probedEndpoints = probedEndpointsList.distinctBy { it.path }
    )
}

/**
 * Lays the server's record of a target (ghost-browser/src/recon/appMapSheet.js: tab-separated lines) over what the chat
 * shows. A recon that runs without an agent leaves no tool steps in the chat, so the chat alone always said 0 done.
 */
fun mergeServerAppMap(map: ParsedAppMap, sheet: String?): ParsedAppMap {
    if (sheet.isNullOrBlank()) return map
    val rows = sheet.lines().map { it.split("\t") }.filter { it.size >= 2 && it[1].isNotBlank() }
    fun all(kind: String) = rows.filter { it[0] == kind }
    val done = all("V").filter { it.size >= 4 }.associateBy { it[1] }
    val vectors = map.vectors.map { v ->
        val r = done[v.id] ?: return@map v
        val status = when (r[2]) { "SAFE" -> AuditVectorStatus.SAFE; "UNSAFE" -> AuditVectorStatus.UNSAFE; else -> return@map v }
        v.copy(status = status, summary = r[3], testedAt = r.getOrElse(4) { "" }, evidence = r.drop(5).filter { it.isNotBlank() }.ifEmpty { listOf(r[3]) })
    }
    val grade = all("G").firstOrNull()
    val findings = all("F").map { r ->
        val severity = r.getOrElse(2) { "INFO" }
        Triple(r[1], severity, when (severity) { "CRITICAL", "HIGH" -> Color(0xFFE5484D); "MEDIUM" -> Color(0xFFF59E0B); "LOW" -> Color(0xFF3B82F6); else -> Color(0xFF94A3B8) })
    }
    val probed = all("E").mapNotNull { r -> r.getOrNull(3)?.toIntOrNull()?.let { st -> ProbedEndpointItem(r[1], r[2], "recon", st, r.getOrElse(4) { "UNKNOWN" }, r.getOrElse(5) { "" }) } }
    val ports = all("P").map { it[1] }
    return map.copy(
        postureScore = grade?.get(1)?.toIntOrNull() ?: map.postureScore,
        exploitabilityGrade = grade?.getOrNull(2)?.ifBlank { null } ?: map.exploitabilityGrade,
        subdomains = (all("S").map { it[1] } + map.subdomains).distinct(),
        ports = if (ports.isNotEmpty()) ports else map.ports,
        routes = (all("R").map { it[1] } + map.routes).distinct(),
        findings = if (done.isNotEmpty() || findings.isNotEmpty()) findings else map.findings,
        historyRuns = all("H").map { it[1] to it.getOrElse(2) { "" } }.ifEmpty { map.historyRuns },
        perimeterNotes = all("N").map { it[1] }.let { n -> if (n.isEmpty()) map.perimeterNotes else listOf("Apex Domain: " + map.domain) + n },
        vectors = vectors,
        completedVectorsCount = vectors.count { it.status != AuditVectorStatus.PENDING },
        safeVectorsCount = vectors.count { it.status == AuditVectorStatus.SAFE },
        unsafeVectorsCount = vectors.count { it.status == AuditVectorStatus.UNSAFE },
        pendingVectorsCount = vectors.count { it.status == AuditVectorStatus.PENDING },
        probedEndpoints = (probed + map.probedEndpoints).distinctBy { it.method + " " + it.path }
    )
}

@Composable
private fun AppMapSheet(
    targetUrl: String,
    chat: AssistantChatView?,
    appProfile: String = "default",
    availableProfiles: List<String> = listOf("default", "operator"),
    onUpdateProfile: ((String) -> Unit)? = null,
    onClose: () -> Unit,
    onLaunchAudit: (String) -> Unit,
    onOpenAppManager: (() -> Unit)? = null
) {
    val cs = MaterialTheme.colorScheme
    // read again whenever the sheet opens, the target changes or a turn (a finished recon) is added
    var serverSheet by remember(targetUrl) { mutableStateOf<String?>(null) }
    LaunchedEffect(targetUrl, chat?.turns?.size) {
        if (targetUrl.isNotBlank()) AssistantHooks.loadAppMap?.invoke(targetUrl) { if (it != null) serverSheet = it }
    }
    val map = remember(targetUrl, chat?.turns, serverSheet) {
        mergeServerAppMap(parseAppMapFromChat(targetUrl, chat?.turns ?: emptyList()), serverSheet)
    }

    var selectedTab by remember { mutableStateOf(0) }
    var selectedFilter by remember { mutableStateOf("all") } // all | unsafe | safe | pending
    var expandedVectorId by remember { mutableStateOf<String?>(null) }
    var watchEnabled by remember { mutableStateOf(true) }
    var showProfilePicker by remember { mutableStateOf(false) }

    if (showProfilePicker) {
        ProfilePickerSheet(
            currentProfile = appProfile,
            availableProfiles = availableProfiles,
            onSelectProfile = { newProf ->
                onUpdateProfile?.invoke(newProf)
                showProfilePicker = false
            },
            onClose = { showProfilePicker = false }
        )
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color(0x99000000))
            .clickable { onClose() },
        contentAlignment = Alignment.BottomCenter
    ) {
        Surface(
            color = cs.surface,
            contentColor = cs.onSurface,
            shape = RoundedCornerShape(22.dp, 22.dp, 0.dp, 0.dp),
            tonalElevation = 8.dp,
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.92f)
                .clickable(enabled = false) {}
        ) {
            Column(Modifier.fillMaxSize()) {
                Spacer(Modifier.height(10.dp))
                Box(Modifier.align(Alignment.CenterHorizontally).width(40.dp).height(4.dp).clip(CircleShape).background(cs.outline))

                // Header (Clean, uncompressed layout)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        Modifier.size(36.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.18f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Public, null, tint = Color(0xFFE5484D), modifier = Modifier.size(20.dp))
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(map.domain.ifBlank { "Living App Map" }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Spacer(Modifier.width(6.dp))
                            Surface(shape = RoundedCornerShape(4.dp), color = Color(0xFFE5484D).copy(alpha = 0.15f)) {
                                Text("LIVING MAP", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE5484D), modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.dp))
                            }
                        }
                        Text(targetUrl.ifBlank { "https://target-domain.com" }, fontSize = 11.sp, color = cs.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (onOpenAppManager != null) {
                        Surface(
                            onClick = onOpenAppManager,
                            shape = RoundedCornerShape(8.dp),
                            color = cs.surfaceVariant.copy(alpha = 0.7f),
                            border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                            modifier = Modifier.padding(end = 4.dp)
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(Icons.Default.Tune, null, tint = cs.onSurface, modifier = Modifier.size(13.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Apps", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = cs.onSurface)
                            }
                        }
                    }
                    IconButton(onClick = onClose) {
                        Icon(Icons.Default.Close, null, tint = cs.onSurfaceVariant)
                    }
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Scrollable content
                Column(
                    Modifier
                        .weight(1f)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 10.dp)
                ) {
                    // Dedicated Ghost Browser Audit Profile Banner
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = cs.surfaceVariant.copy(alpha = 0.45f),
                        border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth().clickable { showProfilePicker = true }
                    ) {
                        Row(
                            Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                                Box(
                                    Modifier.size(28.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.15f)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(Icons.Default.AccountCircle, null, tint = Color(0xFFE5484D), modifier = Modifier.size(16.dp))
                                }
                                Spacer(Modifier.width(8.dp))
                                Column {
                                    Text("AUDIT SESSION PROFILE", fontSize = 8.5.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.6.sp, color = cs.onSurfaceVariant)
                                    Text(appProfile, fontSize = 13.sp, fontWeight = FontWeight.Bold, color = cs.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            Surface(
                                shape = RoundedCornerShape(6.dp),
                                color = Color(0xFFE5484D).copy(alpha = 0.15f),
                                border = BorderStroke(1.dp, Color(0xFFE5484D).copy(alpha = 0.4f))
                            ) {
                                Row(Modifier.padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text("Change", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFFE5484D))
                                    Spacer(Modifier.width(2.dp))
                                    Icon(Icons.Default.ArrowDropDown, null, tint = Color(0xFFE5484D), modifier = Modifier.size(14.dp))
                                }
                            }
                        }
                    }

                    // Authenticated checks: sign in with a test account, then recon runs SIGNED IN (reaches pages a visitor never sees).
                    if (AssistantHooks.signInForAuthedRecon != null && targetUrl.isNotBlank()) {
                        val armed = AssistantHooks.authedArmedTarget.value == targetUrl
                        Spacer(Modifier.height(10.dp))
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = Color(0xFF10B981).copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, Color(0xFF10B981).copy(alpha = 0.40f)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(Modifier.padding(12.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Icon(Icons.Default.Lock, null, tint = Color(0xFF10B981), modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("AUTHENTICATED CHECKS", fontSize = 9.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.6.sp, color = Color(0xFF10B981))
                                }
                                Spacer(Modifier.height(4.dp))
                                // One tap: the app makes the profile (synced) and opens the site in it; the recon then runs in that SAME profile.
                                Text(
                                    if (armed) "A tab opened in its own signed-in profile. Log in there with the test account, then tap Run authenticated checks — the recon crawls as that account and reaches pages a visitor never sees."
                                    else "One tap opens the site in its own profile (made and synced for you) so you can sign in; then run the recon signed in. Read-only: it never submits a form or changes anything.",
                                    fontSize = 11.5.sp, color = cs.onSurface.copy(alpha = 0.85f)
                                )
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Surface(
                                        onClick = { AssistantHooks.signInForAuthedRecon?.invoke(targetUrl, appProfile) },
                                        shape = RoundedCornerShape(8.dp),
                                        color = if (armed) cs.surface else Color(0xFF10B981).copy(alpha = 0.18f),
                                        border = BorderStroke(1.dp, Color(0xFF10B981).copy(alpha = 0.45f))
                                    ) {
                                        Row(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Icon(Icons.Default.OpenInNew, null, tint = Color(0xFF10B981), modifier = Modifier.size(14.dp))
                                            Spacer(Modifier.width(4.dp))
                                            Text(if (armed) "Sign in again" else "Open sign-in browser", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF10B981))
                                        }
                                    }
                                    if (armed) {
                                        Surface(
                                            onClick = { onClose(); AssistantHooks.runAuthedRecon?.invoke(targetUrl, appProfile) },
                                            shape = RoundedCornerShape(8.dp),
                                            color = Color(0xFF10B981),
                                            border = BorderStroke(1.dp, Color(0xFF10B981))
                                        ) {
                                            Row(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Icon(Icons.Default.PlayArrow, null, tint = Color.White, modifier = Modifier.size(14.dp))
                                                Spacer(Modifier.width(4.dp))
                                                Text("Run authenticated checks", fontSize = 11.5.sp, fontWeight = FontWeight.Bold, color = Color.White)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(10.dp))
                    // Dual-Scorecard Glassmorphic Banner with Audit Progress
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = cs.surfaceVariant.copy(alpha = 0.35f),
                        border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.5f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(Modifier.padding(14.dp)) {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column {
                                    Text("APP SECURITY POSTURE & MATRIX", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                                    Spacer(Modifier.height(2.dp))
                                    Text("Verified Vectors & Attack Surface", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = cs.onSurface)
                                }
                                Surface(shape = RoundedCornerShape(6.dp), color = Color(0xFF94A3B8).copy(alpha = 0.15f)) {
                                    Text(map.exploitabilityGrade, fontSize = 12.sp, fontWeight = FontWeight.Bold, color = Color(0xFF94A3B8), modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp))
                                }
                            }
                            Spacer(Modifier.height(12.dp))
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Surface(
                                    modifier = Modifier.weight(1f),
                                    shape = RoundedCornerShape(10.dp),
                                    color = cs.surface,
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f))
                                ) {
                                    Column(Modifier.padding(10.dp)) {
                                        Text("Perimeter Posture", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                        Spacer(Modifier.height(2.dp))
                                        Text(if (map.postureScore < 0) "Not assessed" else "${map.postureScore} / 100", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981))
                                        Text("DNS • TLS • WAF", fontSize = 9.sp, color = cs.onSurfaceVariant.copy(alpha = 0.7f))
                                    }
                                }
                                Surface(
                                    modifier = Modifier.weight(1f),
                                    shape = RoundedCornerShape(10.dp),
                                    color = cs.surface,
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f))
                                ) {
                                    Column(Modifier.padding(10.dp)) {
                                        Text("Audit Coverage", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                        Spacer(Modifier.height(2.dp))
                                        Text("${map.completedVectorsCount} / ${map.totalVectors} Done", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = if (map.completedVectorsCount > 0) Color(0xFF3B82F6) else cs.onSurfaceVariant)
                                        Text(if (map.unsafeVectorsCount > 0) "${map.unsafeVectorsCount} Alert(s) Found" else "${map.safeVectorsCount} Verified Clean", fontSize = 9.sp, color = if (map.unsafeVectorsCount > 0) Color(0xFFE5484D) else Color(0xFF10B981))
                                    }
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))

                    // Segmented Tabs: Horizontally scrollable so labels never squeeze or wrap
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        val tabs = listOf("Audit Matrix", "Endpoints & Gaps (${map.probedEndpoints.size})", "Attack Surface", "Findings", "Timeline")
                        tabs.forEachIndexed { idx, label ->
                            val active = selectedTab == idx
                            Surface(
                                modifier = Modifier.height(34.dp).clickable { selectedTab = idx },
                                shape = RoundedCornerShape(8.dp),
                                color = if (active) Color(0xFFE5484D) else cs.surfaceVariant.copy(alpha = 0.5f),
                                contentColor = if (active) Color.White else cs.onSurfaceVariant
                            ) {
                                Box(Modifier.padding(horizontal = 14.dp, vertical = 6.dp), contentAlignment = Alignment.Center) {
                                    Text(
                                        label,
                                        fontSize = 11.sp,
                                        fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))

                    when (selectedTab) {
                        0 -> {
                            // ── TAB 0: AUDIT MATRIX (What's Done, Safe, Unsafe, and Pending) ──
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text("AUDIT VECTORS & COVERAGE", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                                Text("${map.completedVectorsCount} of ${map.totalVectors} Audited", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF3B82F6))
                            }
                            Spacer(Modifier.height(8.dp))

                            // Filter Chips Row: [All, Unsafe, Safe, Pending]
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                val filterPills = listOf(
                                    Triple("all", "All (${map.totalVectors})", cs.onSurface),
                                    Triple("unsafe", "Unsafe (${map.unsafeVectorsCount})", Color(0xFFE5484D)),
                                    Triple("safe", "Safe (${map.safeVectorsCount})", Color(0xFF10B981)),
                                    Triple("pending", "Pending (${map.pendingVectorsCount})", Color(0xFFF59E0B))
                                )
                                filterPills.forEach { (fid, flabel, fcolor) ->
                                    val isSelected = selectedFilter == fid
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = if (isSelected) fcolor.copy(alpha = 0.18f) else cs.surfaceVariant.copy(alpha = 0.4f),
                                        border = BorderStroke(1.dp, if (isSelected) fcolor else cs.outline.copy(alpha = 0.3f)),
                                        modifier = Modifier.clickable { selectedFilter = fid }
                                    ) {
                                        Text(
                                            flabel,
                                            fontSize = 10.sp,
                                            fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium,
                                            color = if (isSelected) fcolor else cs.onSurfaceVariant,
                                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                                        )
                                    }
                                }
                            }

                            Spacer(Modifier.height(12.dp))

                            // Filtered Vectors List
                            val filteredVectors = map.vectors.filter { v ->
                                when (selectedFilter) {
                                    "unsafe" -> v.status == AuditVectorStatus.UNSAFE
                                    "safe" -> v.status == AuditVectorStatus.SAFE
                                    "pending" -> v.status == AuditVectorStatus.PENDING
                                    else -> true
                                }
                            }

                            if (filteredVectors.isEmpty()) {
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = cs.surface,
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f)),
                                    modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp)
                                ) {
                                    Column(Modifier.padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                                        Text("No vectors match the current filter", fontSize = 12.sp, color = cs.onSurfaceVariant)
                                    }
                                }
                            } else {
                                filteredVectors.forEach { v ->
                                    val isExpanded = expandedVectorId == v.id
                                    val statusColor = when (v.status) {
                                        AuditVectorStatus.SAFE -> Color(0xFF10B981)
                                        AuditVectorStatus.UNSAFE -> Color(0xFFE5484D)
                                        AuditVectorStatus.PENDING -> Color(0xFFF59E0B)
                                    }
                                    val statusBadge = when (v.status) {
                                        AuditVectorStatus.SAFE -> "SAFE / HARDENED"
                                        AuditVectorStatus.UNSAFE -> "ALERT / VULNERABLE"
                                        AuditVectorStatus.PENDING -> "NOT RUN YET"
                                    }

                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = cs.surface,
                                        border = BorderStroke(1.dp, if (isExpanded) statusColor.copy(alpha = 0.8f) else cs.outline.copy(alpha = 0.4f)),
                                        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp).clickable {
                                            expandedVectorId = if (isExpanded) null else v.id
                                        }
                                    ) {
                                        Column(Modifier.padding(12.dp)) {
                                            // Top Row: Category Tag + Status Badge
                                            Row(
                                                Modifier.fillMaxWidth(),
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Surface(shape = RoundedCornerShape(4.dp), color = cs.surfaceVariant) {
                                                    Text(v.category.uppercase(), fontSize = 8.sp, fontWeight = FontWeight.Bold, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
                                                }
                                                Surface(shape = RoundedCornerShape(4.dp), color = statusColor.copy(alpha = 0.15f)) {
                                                    Text(statusBadge, fontSize = 9.sp, fontWeight = FontWeight.Bold, color = statusColor, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                                                }
                                            }

                                            Spacer(Modifier.height(6.dp))

                                            // Title Row
                                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                                Box(Modifier.size(8.dp).clip(CircleShape).background(statusColor))
                                                Spacer(Modifier.width(8.dp))
                                                Text(v.name, fontSize = 12.sp, fontWeight = FontWeight.Bold, color = cs.onSurface, modifier = Modifier.weight(1f))
                                                Icon(
                                                    if (isExpanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                                                    null,
                                                    tint = cs.onSurfaceVariant,
                                                    modifier = Modifier.size(18.dp)
                                                )
                                            }

                                            Spacer(Modifier.height(4.dp))
                                            Text(v.summary, fontSize = 11.sp, color = cs.onSurfaceVariant)

                                            // Quick Action if Pending
                                            if (v.status == AuditVectorStatus.PENDING && !isExpanded) {
                                                Spacer(Modifier.height(8.dp))
                                                Surface(
                                                    onClick = { onLaunchAudit(v.prompt) },
                                                    shape = RoundedCornerShape(6.dp),
                                                    color = Color(0xFFE5484D).copy(alpha = 0.12f),
                                                    border = BorderStroke(1.dp, Color(0xFFE5484D).copy(alpha = 0.4f)),
                                                    modifier = Modifier.fillMaxWidth()
                                                ) {
                                                    Row(
                                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.Center
                                                    ) {
                                                        Icon(Icons.Default.PlayArrow, null, tint = Color(0xFFE5484D), modifier = Modifier.size(14.dp))
                                                        Spacer(Modifier.width(6.dp))
                                                        Text("Run Audit on this Vector", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE5484D))
                                                    }
                                                }
                                            }

                                            // Expanded Details
                                            if (isExpanded) {
                                                Spacer(Modifier.height(10.dp))
                                                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.2f)))
                                                Spacer(Modifier.height(8.dp))

                                                if (v.cwe.isNotBlank()) {
                                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                                        Text("Standard: ", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                                        Text(v.cwe, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF3B82F6))
                                                    }
                                                    Spacer(Modifier.height(6.dp))
                                                }

                                                Text("TELEMETRY & EVIDENCE", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = cs.onSurfaceVariant, letterSpacing = 0.5.sp)
                                                Spacer(Modifier.height(4.dp))

                                                if (v.evidence.isEmpty()) {
                                                    Text(if (v.status == AuditVectorStatus.PENDING) "Audit has not been launched yet. Tap 'Launch Vector Audit' to run this scan." else "Verified safe during baseline scan.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                                } else {
                                                    v.evidence.forEach { ev ->
                                                        Row(Modifier.padding(vertical = 2.dp), verticalAlignment = Alignment.Top) {
                                                            Text("• ", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = statusColor)
                                                            Text(ev, fontSize = 11.sp, color = cs.onSurface)
                                                        }
                                                    }
                                                }

                                                Spacer(Modifier.height(10.dp))
                                                Button(
                                                    onClick = { onLaunchAudit(v.prompt) },
                                                    shape = RoundedCornerShape(8.dp),
                                                    colors = ButtonDefaults.buttonColors(containerColor = if (v.status == AuditVectorStatus.PENDING) Color(0xFFE5484D) else cs.surfaceVariant, contentColor = if (v.status == AuditVectorStatus.PENDING) Color.White else cs.onSurface),
                                                    modifier = Modifier.fillMaxWidth().height(36.dp)
                                                ) {
                                                    Icon(if (v.status == AuditVectorStatus.PENDING) Icons.Default.PlayArrow else Icons.Default.Refresh, null, modifier = Modifier.size(14.dp))
                                                    Spacer(Modifier.width(6.dp))
                                                    Text(if (v.status == AuditVectorStatus.PENDING) "Launch Vector Audit" else "Re-run Vector Audit", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        1 -> {
                            // ── TAB 1: ENDPOINTS & GAPS (this tab used to draw the attack surface, and tab 2 nothing) ──
                            Text("PROBED ENDPOINTS", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                            Spacer(Modifier.height(8.dp))
                            if (map.probedEndpoints.isEmpty()) {
                                Text("No endpoint has been probed on its own yet. " + (if (map.routes.isEmpty()) "Run a recon to find them." else "${map.routes.size} known routes are listed under Attack Surface."), fontSize = 11.sp, color = cs.onSurfaceVariant)
                            }
                            map.probedEndpoints.forEach { e ->
                                Surface(shape = RoundedCornerShape(10.dp), color = cs.surface, border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)), modifier = Modifier.fillMaxWidth().padding(bottom = 6.dp)) {
                                    Column(Modifier.padding(10.dp)) {
                                        Text("${e.method} ${e.path}", fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurface)
                                        Text("HTTP ${e.status}, ${e.securityStatus}" + (if (e.finding.isBlank()) "" else ": " + e.finding), fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                }
                            }
                        }

                        2 -> {
                            // ── TAB 2: ATTACK SURFACE LIVING MAP ──
                            Text("DISCOVERED ATTACK SURFACE", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                            Spacer(Modifier.height(8.dp))

                            // Perimeter & DNS Card
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = cs.surface,
                                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                            ) {
                                Column(Modifier.padding(12.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Icon(Icons.Default.Public, null, tint = Color(0xFFE5484D), modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(6.dp))
                                        Text("Perimeter & DNS Posture", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    map.perimeterNotes.forEach { note ->
                                        Text(note, fontSize = 11.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(vertical = 1.dp))
                                    }
                                }
                            }

                            // Subdomains
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = cs.surface,
                                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                            ) {
                                Column(Modifier.padding(12.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Icon(Icons.Default.Public, null, tint = Color(0xFF3B82F6), modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(6.dp))
                                        Text("Verified Subdomains (CT Logs & SANs)", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                        Spacer(Modifier.width(6.dp))
                                        Text("(${map.subdomains.size})", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    if (map.subdomains.isEmpty()) {
                                        Text("No subdomains discovered yet. Run gb_recon to query CT logs.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    } else {
                                        map.subdomains.forEach { s ->
                                            Row(Modifier.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Box(Modifier.size(6.dp).clip(CircleShape).background(Color(0xFF10B981)))
                                                Spacer(Modifier.width(6.dp))
                                                Text(s, fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurface)
                                                if (s == map.domain) {
                                                    Spacer(Modifier.width(6.dp))
                                                    Surface(shape = RoundedCornerShape(3.dp), color = cs.surfaceVariant) {
                                                        Text("APEX", fontSize = 8.sp, fontWeight = FontWeight.Bold, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 3.dp, vertical = 1.dp))
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // Open Ports & Services
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = cs.surface,
                                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                            ) {
                                Column(Modifier.padding(12.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Icon(Icons.Default.Shield, null, tint = Color(0xFFF59E0B), modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(6.dp))
                                        Text("Open Ports & Daemon Banners", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                        Spacer(Modifier.width(6.dp))
                                        Text("(${map.ports.size})", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    if (map.ports.isEmpty()) {
                                        Text("No open ports mapped yet. Run port scan to probe services.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    } else {
                                        map.ports.forEach { p ->
                                            Row(Modifier.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Box(Modifier.size(6.dp).clip(CircleShape).background(Color(0xFFF59E0B)))
                                                Spacer(Modifier.width(6.dp))
                                                Text(p, fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurface)
                                            }
                                        }
                                    }
                                }
                            }

                            // Mapped SPA Client Routes
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = cs.surface,
                                border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                            ) {
                                Column(Modifier.padding(12.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Icon(Icons.Default.TouchApp, null, tint = Color(0xFF8B5CF6), modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(6.dp))
                                        Text("Mapped SPA Client Routes & Endpoints", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                        Spacer(Modifier.width(6.dp))
                                        Text("(${map.routes.size})", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    if (map.routes.isEmpty()) {
                                        Text("No SPA routes mapped yet. Run gb_audit_semantic_surface to crawl client-side routes.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    } else {
                                        map.routes.forEach { r ->
                                            Row(Modifier.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Box(Modifier.size(6.dp).clip(CircleShape).background(Color(0xFF8B5CF6)))
                                                Spacer(Modifier.width(6.dp))
                                                Text(r, fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurface)
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        3 -> {
                            // ── TAB 3: FINDINGS & ADVISORIES ──
                            Text("ATTACK FINDINGS & SECURITY VERIFICATIONS", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                            Spacer(Modifier.height(8.dp))

                            if (map.findings.isEmpty()) {
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = Color(0xFF10B981).copy(alpha = 0.08f),
                                    border = BorderStroke(1.dp, Color(0xFF10B981).copy(alpha = 0.3f)),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Column(Modifier.padding(14.dp)) {
                                        Text("No verified findings available", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981))
                                        Spacer(Modifier.height(4.dp))
                                        Text("An empty list does not establish that the target is secure.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                }
                            } else {
                                map.findings.forEach { (title, badge, color) ->
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = cs.surface,
                                        border = BorderStroke(1.dp, color.copy(alpha = 0.4f)),
                                        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                                    ) {
                                        Column(Modifier.padding(12.dp)) {
                                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                                Surface(shape = RoundedCornerShape(4.dp), color = color.copy(alpha = 0.15f)) {
                                                    Text(badge, fontSize = 9.sp, fontWeight = FontWeight.Bold, color = color, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                                                }
                                                Text("Security Standard", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                            }
                                            Spacer(Modifier.height(6.dp))
                                            Text(title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = cs.onSurface)
                                        }
                                    }
                                }
                            }
                        }

                        4 -> {
                            // ── TAB 4: AUDIT TIMELINE & RUN HISTORY ──
                            Text("AUDIT & RECON TIMELINE", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                            Spacer(Modifier.height(8.dp))

                            if (map.historyRuns.isEmpty()) {
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    color = cs.surface,
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f)),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Column(Modifier.padding(14.dp)) {
                                        Text("No Previous Audits", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                        Spacer(Modifier.height(4.dp))
                                        Text("Tap 'Launch Full Recon Audit' below to execute the first baseline scan.", fontSize = 11.sp, color = cs.onSurfaceVariant)
                                    }
                                }
                            } else {
                                map.historyRuns.forEachIndexed { hIdx, (title, desc) ->
                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = cs.surface,
                                        border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f)),
                                        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)
                                    ) {
                                        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Box(
                                                Modifier.size(28.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.15f)),
                                                contentAlignment = Alignment.Center
                                            ) {
                                                Text("#${hIdx + 1}", fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE5484D))
                                            }
                                            Spacer(Modifier.width(10.dp))
                                            Column(Modifier.weight(1f)) {
                                                Text(title, fontSize = 12.sp, fontWeight = FontWeight.Bold, color = cs.onSurface)
                                                Spacer(Modifier.height(2.dp))
                                                Text(desc, fontSize = 11.sp, color = cs.onSurfaceVariant)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(16.dp))
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Bottom Action Bar
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedButton(
                        onClick = onClose,
                        shape = RoundedCornerShape(10.dp),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
                        modifier = Modifier.height(42.dp)
                    ) {
                        Text("Close", fontSize = 12.sp, maxLines = 1)
                    }
                    OutlinedButton(
                        onClick = {
                            onLaunchAudit("Execute Enterprise Deep Spidering on $targetUrl with autoAuth true")
                        },
                        shape = RoundedCornerShape(10.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                        modifier = Modifier.weight(1f).height(42.dp)
                    ) {
                        Icon(Icons.Default.AccountCircle, null, tint = Color(0xFF3B82F6), modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Auto-Auth", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                    }
                    Button(
                        onClick = {
                            onLaunchAudit("Execute Enterprise Deep Spidering and AppSec reconnaissance on $targetUrl using profile \"$appProfile\"")
                        },
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFE5484D), contentColor = Color.White),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
                        modifier = Modifier.weight(1.3f).height(42.dp)
                    ) {
                        Icon(Icons.Default.PlayArrow, null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            if (appProfile.isNotBlank() && appProfile != "default") "Audit ($appProfile)" else "Audit Target",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AppManagerSheet(
    apps: List<ManagedAppTarget>,
    activeUrl: String,
    availableProfiles: List<String> = listOf("default", "operator"),
    onSelectApp: (ManagedAppTarget) -> Unit,
    onViewAppMap: (ManagedAppTarget) -> Unit,
    onUpdateProfile: (ManagedAppTarget, String) -> Unit,
    onAddApp: (name: String, url: String, profile: String) -> Unit,
    onDeleteApp: (ManagedAppTarget) -> Unit,
    onViewRangeEvidence: (Long) -> Unit,
    onClose: () -> Unit
) {
    val cs = MaterialTheme.colorScheme
    var selectedFilter by remember { mutableStateOf(0) } // 0: All, 1: Cluster, 2: External, 3: Scans
    var appSearch by remember { mutableStateOf("") }
    var showAddForm by remember(apps.isEmpty()) { mutableStateOf(apps.isEmpty()) }
    var newAppName by remember { mutableStateOf("") }
    var newAppUrl by remember { mutableStateOf("") }
    var newAppProfile by remember { mutableStateOf("default") }
    var pickingProfileForApp by remember { mutableStateOf<ManagedAppTarget?>(null) }
    var pickingProfileForNewApp by remember { mutableStateOf(false) }

    if (pickingProfileForApp != null) {
        val targetApp = pickingProfileForApp!!
        ProfilePickerSheet(
            currentProfile = targetApp.profile,
            availableProfiles = availableProfiles,
            onSelectProfile = { newProf ->
                onUpdateProfile(targetApp, newProf)
                pickingProfileForApp = null
            },
            onClose = { pickingProfileForApp = null }
        )
    }
    if (pickingProfileForNewApp) {
        ProfilePickerSheet(
            currentProfile = newAppProfile,
            availableProfiles = availableProfiles,
            onSelectProfile = { newProf ->
                newAppProfile = newProf
                pickingProfileForNewApp = false
            },
            onClose = { pickingProfileForNewApp = false }
        )
    }

    val filteredApps = when (selectedFilter) {
        1 -> apps.filter { it.isCluster }
        2 -> apps.filter { !it.isCluster && it.sourceEvidenceId < 0 }
        3 -> apps.filter { it.sourceEvidenceId > 0 }
        else -> apps
    }.filter { appSearch.isBlank() || it.name.contains(appSearch, true) || it.url.contains(appSearch, true) || it.sourceCidr.contains(appSearch, true) }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color(0x99000000))
            .clickable { onClose() },
        contentAlignment = Alignment.BottomCenter
    ) {
        Surface(
            color = cs.surface,
            contentColor = cs.onSurface,
            shape = RoundedCornerShape(22.dp, 22.dp, 0.dp, 0.dp),
            tonalElevation = 8.dp,
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.90f)
                .clickable(enabled = false) {}
        ) {
            Column(Modifier.fillMaxSize()) {
                Spacer(Modifier.height(10.dp))
                Box(Modifier.align(Alignment.CenterHorizontally).width(40.dp).height(4.dp).clip(CircleShape).background(cs.outline))

                // Header
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Box(
                        Modifier.size(36.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.18f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Default.Security, null, tint = Color(0xFFE5484D), modifier = Modifier.size(20.dp))
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("Application Workspaces", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                            Spacer(Modifier.width(6.dp))
                            Surface(shape = RoundedCornerShape(4.dp), color = Color(0xFF10B981).copy(alpha = 0.15f)) {
                                Text(if (apps.any { it.isCluster }) "LOCAL + CLUSTER" else "LOCAL", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981), modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp))
                            }
                        }
                        Text("${apps.size} Managed Apps • Ingress & Target Maps", fontSize = 11.sp, color = cs.onSurfaceVariant)
                    }
                    IconButton(onClick = onClose) {
                        Icon(Icons.Default.Close, null, tint = cs.onSurfaceVariant)
                    }
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Scrollable Content
                Column(
                    Modifier
                        .weight(1f)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 12.dp)
                ) {
                    // Cluster Telemetry Summary Card
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = cs.surfaceVariant.copy(alpha = 0.45f),
                        border = BorderStroke(1.dp, Color(0xFF10B981).copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            Modifier.padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Box(
                                Modifier.size(32.dp).clip(CircleShape).background(Color(0xFF10B981).copy(alpha = 0.18f)),
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(Icons.Default.CheckCircle, null, tint = Color(0xFF10B981), modifier = Modifier.size(18.dp))
                            }
                            Spacer(Modifier.width(10.dp))
                            Column(Modifier.weight(1f)) {
                                Text("Application workspaces", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = cs.onSurface)
                                Text("Saved targets, discovered hosts, and their research history", fontSize = 10.sp, color = cs.onSurfaceVariant)
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))

                    OutlinedTextField(
                        value = appSearch, onValueChange = { appSearch = it },
                        label = { Text("Search apps, hosts or ranges") },
                        leadingIcon = { Icon(Icons.Default.Search, null) },
                        singleLine = true, modifier = Modifier.fillMaxWidth()
                    )
                    Spacer(Modifier.height(10.dp))
                    // Filter tabs
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        val filterLabels = listOf(
                            "All Apps (${apps.size})",
                            "Cluster (${apps.count { it.isCluster }})",
                            "External (${apps.count { !it.isCluster && it.sourceEvidenceId < 0 }})",
                            "Scans (${apps.count { it.sourceEvidenceId > 0 }})"
                        )
                        filterLabels.forEachIndexed { idx, label ->
                            val active = selectedFilter == idx
                            Surface(
                                modifier = Modifier.height(34.dp).clickable { selectedFilter = idx },
                                shape = RoundedCornerShape(8.dp),
                                color = if (active) Color(0xFFE5484D) else cs.surfaceVariant.copy(alpha = 0.5f),
                                contentColor = if (active) Color.White else cs.onSurfaceVariant
                            ) {
                                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Text(label, fontSize = 11.sp, fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                                        modifier = Modifier.padding(horizontal = 10.dp))
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))

                    // + Add App Target Trigger / Inline Form
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = cs.surface,
                        border = BorderStroke(1.dp, if (showAddForm) Color(0xFFE5484D).copy(alpha = 0.5f) else cs.outline.copy(alpha = 0.4f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(Modifier.padding(12.dp)) {
                            Row(
                                Modifier.fillMaxWidth().clickable { showAddForm = !showAddForm },
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Icon(Icons.Default.Add, null, tint = Color(0xFFE5484D), modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Add New App Target or Custom URL", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFFE5484D))
                                }
                                Icon(if (showAddForm) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null, tint = cs.onSurfaceVariant, modifier = Modifier.size(18.dp))
                            }

                            if (showAddForm) {
                                Spacer(Modifier.height(10.dp))
                                Text("Application Name (e.g. Billing Portal)", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                Spacer(Modifier.height(4.dp))
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = cs.surfaceVariant.copy(alpha = 0.4f),
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                    modifier = Modifier.fillMaxWidth().height(36.dp)
                                ) {
                                    Box(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentAlignment = Alignment.CenterStart) {
                                        if (newAppName.isBlank()) Text("My Custom App", fontSize = 12.sp, color = cs.onSurfaceVariant.copy(alpha = 0.5f))
                                        BasicTextField(
                                            value = newAppName,
                                            onValueChange = { newAppName = it },
                                            textStyle = TextStyle(fontSize = 12.sp, color = cs.onSurface),
                                            singleLine = true,
                                            modifier = Modifier.fillMaxWidth()
                                        )
                                    }
                                }

                                Spacer(Modifier.height(8.dp))
                                Text("URL or Domain (e.g. https://api.myapp.com)", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                Spacer(Modifier.height(4.dp))
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = cs.surfaceVariant.copy(alpha = 0.4f),
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                    modifier = Modifier.fillMaxWidth().height(36.dp)
                                ) {
                                    Box(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentAlignment = Alignment.CenterStart) {
                                        if (newAppUrl.isBlank()) Text("https://example.com", fontSize = 12.sp, color = cs.onSurfaceVariant.copy(alpha = 0.5f))
                                        BasicTextField(
                                            value = newAppUrl,
                                            onValueChange = { newAppUrl = it },
                                            textStyle = TextStyle(fontSize = 12.sp, color = cs.onSurface),
                                            singleLine = true,
                                            modifier = Modifier.fillMaxWidth()
                                        )
                                    }
                                }

                                Spacer(Modifier.height(8.dp))
                                Text("Ghost Browser Session Profile", fontSize = 10.sp, color = cs.onSurfaceVariant)
                                Spacer(Modifier.height(4.dp))
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = cs.surfaceVariant.copy(alpha = 0.4f),
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                                    modifier = Modifier.fillMaxWidth().height(36.dp).clickable { pickingProfileForNewApp = true }
                                ) {
                                    Row(
                                        Modifier.fillMaxSize().padding(horizontal = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Icon(Icons.Default.AccountCircle, null, tint = Color(0xFFE5484D), modifier = Modifier.size(15.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text(newAppProfile.ifBlank { "default" }, fontSize = 12.sp, color = cs.onSurface, fontWeight = FontWeight.SemiBold)
                                        }
                                        Text("Select Profile ▾", fontSize = 10.sp, color = Color(0xFFE5484D), fontWeight = FontWeight.SemiBold)
                                    }
                                }

                                Spacer(Modifier.height(10.dp))
                                Button(
                                    onClick = {
                                        if (newAppUrl.isNotBlank()) {
                                            onAddApp(newAppName.trim(), newAppUrl.trim(), newAppProfile.trim())
                                            newAppName = ""
                                            newAppUrl = ""
                                            showAddForm = false
                                        }
                                    },
                                    enabled = newAppUrl.isNotBlank(),
                                    shape = RoundedCornerShape(8.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFE5484D), contentColor = Color.White),
                                    modifier = Modifier.fillMaxWidth().height(38.dp)
                                ) {
                                    Text("Save Target & Build App Map", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))

                    Text("MANAGED APPLICATIONS (${filteredApps.size})", fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp, color = cs.onSurfaceVariant)
                    Spacer(Modifier.height(8.dp))

                    if (filteredApps.isEmpty()) {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = cs.surfaceVariant.copy(alpha = 0.35f),
                            border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.35f)),
                            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp)
                        ) {
                            Column(
                                Modifier.padding(20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally
                            ) {
                                Box(
                                    Modifier.size(40.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.15f)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(Icons.Default.Security, null, tint = Color(0xFFE5484D), modifier = Modifier.size(20.dp))
                                }
                                Spacer(Modifier.height(10.dp))
                                Text(if (apps.isEmpty()) "No application workspaces yet" else "No matching apps", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = cs.onSurface)
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    if (apps.isEmpty()) "Add a target domain above or research a discovered web host."
                                    else "Try another search or filter.",
                                    fontSize = 11.sp,
                                    color = cs.onSurfaceVariant,
                                    textAlign = androidx.compose.ui.text.style.TextAlign.Center
                                )
                            }
                        }
                    } else {
                        filteredApps.forEach { app ->
                        val isActive = app.url.trimEnd('/') == activeUrl.trimEnd('/')
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = cs.surface,
                            border = BorderStroke(
                                if (isActive) 1.5.dp else 1.dp,
                                if (isActive) Color(0xFFE5484D) else cs.outline.copy(alpha = 0.4f)
                            ),
                            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp)
                        ) {
                            Column(Modifier.padding(12.dp)) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                                        Text(app.name, fontSize = 13.sp, fontWeight = FontWeight.Bold, color = cs.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Spacer(Modifier.width(6.dp))
                                        if (app.isCluster) {
                                            Surface(shape = RoundedCornerShape(4.dp), color = Color(0xFF10B981).copy(alpha = 0.15f)) {
                                                Text("K3S CLUSTER", fontSize = 8.sp, fontWeight = FontWeight.Bold, color = Color(0xFF10B981), modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.dp))
                                            }
                                        } else {
                                            Surface(shape = RoundedCornerShape(4.dp), color = Color(0xFF3B82F6).copy(alpha = 0.15f)) {
                                                Text(if (app.sourceEvidenceId > 0) "SCAN" else "EXTERNAL", fontSize = 8.sp, fontWeight = FontWeight.Bold, color = Color(0xFF3B82F6), modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.dp))
                                            }
                                        }
                                    }
                                    if (isActive) {
                                        Surface(shape = RoundedCornerShape(6.dp), color = Color(0xFFE5484D).copy(alpha = 0.15f)) {
                                            Row(Modifier.padding(horizontal = 6.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Box(Modifier.size(6.dp).clip(CircleShape).background(Color(0xFFE5484D)))
                                                Spacer(Modifier.width(4.dp))
                                                Text("ACTIVE TARGET", fontSize = 9.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE5484D))
                                            }
                                        }
                                    }
                                }

                                Spacer(Modifier.height(4.dp))
                                Text(app.url, fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurfaceVariant)

                                if (app.sourceEvidenceId > 0) {
                                    Spacer(Modifier.height(6.dp))
                                    TextButton(onClick = { onViewRangeEvidence(app.sourceEvidenceId) }) {
                                        Icon(Icons.Default.Radar, null, modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(5.dp))
                                        Text("View scan evidence · ${app.sourceCidr}")
                                    }
                                }

                                if (app.description.isNotBlank()) {
                                    Spacer(Modifier.height(4.dp))
                                    Text(app.description, fontSize = 10.sp, color = cs.onSurfaceVariant.copy(alpha = 0.8f))
                                }

                                Spacer(Modifier.height(8.dp))
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Surface(shape = RoundedCornerShape(6.dp), color = cs.surfaceVariant.copy(alpha = 0.5f)) {
                                        Text("Not assessed", fontSize = 9.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFF10B981), modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                                    }
                                    Surface(shape = RoundedCornerShape(6.dp), color = cs.surfaceVariant.copy(alpha = 0.5f)) {
                                        Text("${app.subdomainsCount} Subdomains", fontSize = 9.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                                    }
                                    Surface(shape = RoundedCornerShape(6.dp), color = cs.surfaceVariant.copy(alpha = 0.5f)) {
                                        Text(app.category, fontSize = 9.sp, color = cs.onSurfaceVariant, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                                    }
                                }

                                // APP_MANAGER_PROFILE_SELECTOR
                                Spacer(Modifier.height(8.dp))
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = cs.surfaceVariant.copy(alpha = 0.4f),
                                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.3f)),
                                    modifier = Modifier.fillMaxWidth().clickable { pickingProfileForApp = app }
                                ) {
                                    Row(
                                        Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Icon(Icons.Default.AccountCircle, null, tint = Color(0xFFE5484D), modifier = Modifier.size(14.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text("GB PROFILE:", fontSize = 8.5.sp, fontWeight = FontWeight.Bold, color = cs.onSurfaceVariant)
                                            Spacer(Modifier.width(6.dp))
                                            Text(app.profile.ifBlank { "default" }, fontSize = 11.sp, fontWeight = FontWeight.Bold, color = cs.onSurface)
                                        }
                                        Surface(
                                            shape = RoundedCornerShape(4.dp),
                                            color = Color(0xFFE5484D).copy(alpha = 0.15f)
                                        ) {
                                            Row(Modifier.padding(horizontal = 6.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                                                Text("Change", fontSize = 9.sp, fontWeight = FontWeight.SemiBold, color = Color(0xFFE5484D))
                                                Spacer(Modifier.width(2.dp))
                                                Icon(Icons.Default.ArrowDropDown, null, tint = Color(0xFFE5484D), modifier = Modifier.size(12.dp))
                                            }
                                        }
                                    }
                                }
                                Text("Tip: Log in yourself in this profile via Ghost Browser to run authenticated audits with your cookies.", fontSize = 9.sp, color = cs.onSurfaceVariant.copy(alpha = 0.7f), modifier = Modifier.padding(top = 2.dp))

                                Spacer(Modifier.height(10.dp))
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    if (!isActive) {
                                        Button(
                                            onClick = { onSelectApp(app) },
                                            shape = RoundedCornerShape(8.dp),
                                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFE5484D), contentColor = Color.White),
                                            modifier = Modifier.weight(1f).height(34.dp),
                                            contentPadding = PaddingValues(horizontal = 8.dp)
                                        ) {
                                            Text("Select & Target", fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                        }
                                    } else {
                                        Surface(
                                            shape = RoundedCornerShape(8.dp),
                                            color = Color(0xFFE5484D).copy(alpha = 0.12f),
                                            border = BorderStroke(1.dp, Color(0xFFE5484D).copy(alpha = 0.4f)),
                                            modifier = Modifier.weight(1f).height(34.dp)
                                        ) {
                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                Row(verticalAlignment = Alignment.CenterVertically) {
                                                    Icon(Icons.Default.Check, null, tint = Color(0xFFE5484D), modifier = Modifier.size(14.dp))
                                                    Spacer(Modifier.width(4.dp))
                                                    Text("Currently Active", fontSize = 11.sp, fontWeight = FontWeight.Bold, color = Color(0xFFE5484D))
                                                }
                                            }
                                        }
                                    }

                                    OutlinedButton(
                                        onClick = { onViewAppMap(app) },
                                        shape = RoundedCornerShape(8.dp),
                                        modifier = Modifier.weight(1f).height(34.dp),
                                        contentPadding = PaddingValues(horizontal = 8.dp)
                                    ) {
                                        Icon(Icons.Default.Public, null, tint = cs.onSurface, modifier = Modifier.size(13.dp))
                                        Spacer(Modifier.width(4.dp))
                                        Text("Living Map", fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                                    }

                                    if (!app.isCluster) {
                                        IconButton(
                                            onClick = { onDeleteApp(app) },
                                            modifier = Modifier.size(34.dp)
                                        ) {
                                            Icon(Icons.Default.DeleteOutline, "Remove", tint = cs.onSurfaceVariant.copy(alpha = 0.7f), modifier = Modifier.size(16.dp))
                                        }
                                    }
                                }
                            }
                        }
                        }
                    }

                    Spacer(Modifier.height(16.dp))
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Bottom Action
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text("Auto-syncing dossiers with /profiles/targets", fontSize = 10.sp, color = cs.onSurfaceVariant)
                    Button(
                        onClick = onClose,
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = cs.surfaceVariant, contentColor = cs.onSurface),
                        modifier = Modifier.height(36.dp)
                    ) {
                        Text("Done", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}

@Composable
private fun ProfilePickerSheet(
    currentProfile: String,
    availableProfiles: List<String>,
    onSelectProfile: (String) -> Unit,
    onClose: () -> Unit
) {
    val cs = MaterialTheme.colorScheme
    var searchQuery by remember { mutableStateOf("") }
    var customName by remember { mutableStateOf("") }

    val filteredProfiles = remember(searchQuery, availableProfiles) {
        if (searchQuery.isBlank()) availableProfiles
        else availableProfiles.filter { it.contains(searchQuery.trim(), ignoreCase = true) }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color(0x99000000))
            .clickable { onClose() },
        contentAlignment = Alignment.BottomCenter
    ) {
        Surface(
            color = cs.surface,
            contentColor = cs.onSurface,
            shape = RoundedCornerShape(22.dp, 22.dp, 0.dp, 0.dp),
            tonalElevation = 10.dp,
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.75f)
                .clickable(enabled = false) {}
        ) {
            Column(Modifier.fillMaxSize()) {
                Spacer(Modifier.height(10.dp))
                Box(Modifier.align(Alignment.CenterHorizontally).width(40.dp).height(4.dp).clip(CircleShape).background(cs.outline))

                // Title bar
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier.size(32.dp).clip(CircleShape).background(Color(0xFFE5484D).copy(alpha = 0.18f)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Default.AccountCircle, null, tint = Color(0xFFE5484D), modifier = Modifier.size(18.dp))
                        }
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text("Select Ghost Browser Profile", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                            Text("${availableProfiles.size} profiles with active logins & cookies", fontSize = 11.sp, color = cs.onSurfaceVariant)
                        }
                    }
                    IconButton(onClick = onClose) {
                        Icon(Icons.Default.Close, null, tint = cs.onSurfaceVariant)
                    }
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Search field
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = cs.surfaceVariant.copy(alpha = 0.4f),
                    border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .height(40.dp)
                ) {
                    Row(
                        Modifier.fillMaxSize().padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Default.Search, null, tint = cs.onSurfaceVariant, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                            if (searchQuery.isBlank()) {
                                Text("Search ${availableProfiles.size} profiles…", fontSize = 12.sp, color = cs.onSurfaceVariant.copy(alpha = 0.6f))
                            }
                            BasicTextField(
                                value = searchQuery,
                                onValueChange = { searchQuery = it },
                                textStyle = TextStyle(fontSize = 12.sp, color = cs.onSurface),
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                        if (searchQuery.isNotBlank()) {
                            IconButton(onClick = { searchQuery = "" }, modifier = Modifier.size(24.dp)) {
                                Icon(Icons.Default.Close, null, tint = cs.onSurfaceVariant, modifier = Modifier.size(14.dp))
                            }
                        }
                    }
                }

                // Scrollable Profiles List
                Column(
                    Modifier
                        .weight(1f)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                ) {
                    if (filteredProfiles.isEmpty()) {
                        Box(Modifier.fillMaxWidth().padding(vertical = 24.dp), contentAlignment = Alignment.Center) {
                            Text("No profile matching \"$searchQuery\"", fontSize = 12.sp, color = cs.onSurfaceVariant)
                        }
                    } else {
                        filteredProfiles.forEach { prof ->
                            val isSelected = prof == currentProfile
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = if (isSelected) Color(0xFFE5484D).copy(alpha = 0.15f) else cs.surfaceVariant.copy(alpha = 0.25f),
                                border = BorderStroke(1.dp, if (isSelected) Color(0xFFE5484D) else cs.outline.copy(alpha = 0.2f)),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 3.dp)
                                    .clickable {
                                        onSelectProfile(prof)
                                        onClose()
                                    }
                            ) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Icon(
                                            Icons.Default.AccountCircle,
                                            null,
                                            tint = if (isSelected) Color(0xFFE5484D) else cs.onSurfaceVariant,
                                            modifier = Modifier.size(18.dp)
                                        )
                                        Spacer(Modifier.width(10.dp))
                                        Text(
                                            prof,
                                            fontSize = 13.sp,
                                            fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium,
                                            color = if (isSelected) Color(0xFFE5484D) else cs.onSurface
                                        )
                                    }
                                    if (isSelected) {
                                        Surface(
                                            shape = CircleShape,
                                            color = Color(0xFFE5484D)
                                        ) {
                                            Icon(
                                                Icons.Default.Check,
                                                null,
                                                tint = Color.White,
                                                modifier = Modifier.size(16.dp).padding(2.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Box(Modifier.fillMaxWidth().height(1.dp).background(cs.outline.copy(alpha = 0.25f)))

                // Custom profile input row at bottom
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = cs.surfaceVariant.copy(alpha = 0.4f),
                        border = BorderStroke(1.dp, cs.outline.copy(alpha = 0.4f)),
                        modifier = Modifier.weight(1f).height(38.dp)
                    ) {
                        Box(Modifier.fillMaxSize().padding(horizontal = 10.dp), contentAlignment = Alignment.CenterStart) {
                            if (customName.isBlank()) {
                                Text("Or type new profile…", fontSize = 12.sp, color = cs.onSurfaceVariant.copy(alpha = 0.6f))
                            }
                            BasicTextField(
                                value = customName,
                                onValueChange = { customName = it },
                                textStyle = TextStyle(fontSize = 12.sp, color = cs.onSurface),
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    Button(
                        onClick = {
                            if (customName.isNotBlank()) {
                                onSelectProfile(customName.trim())
                                onClose()
                            }
                        },
                        enabled = customName.isNotBlank(),
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFE5484D), contentColor = Color.White),
                        modifier = Modifier.height(38.dp)
                    ) {
                        Text("Apply", fontSize = 12.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}
