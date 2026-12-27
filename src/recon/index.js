'use strict';
/**
 * ghost-browser/src/recon/index.js — Ghost Browser Security Intelligence & Recon Engine
 */

const advisory = require('./advisory');
const perimeter = require('./perimeter');
const sessionProbe = require('./sessionProbe');
const domAuditor = require('./domAuditor');
const redteam = require('./redteam');
const auditorSuite = require('./auditorSuite');
const accountAutomation = require('./accountAutomation');
const headersAuditor = require('./headersAuditor');
const canaryAuditor = require('./canaryAuditor');
const semanticRouter = require('./semanticRouter');
const authMatrixAuditor = require('./authMatrixAuditor');
const patchGenerator = require('./patchGenerator');
const jwtAuditor = require('./jwtAuditor');
const throttlingAuditor = require('./throttlingAuditor');
const dualSessionAuditor = require('./dualSessionAuditor');
const graphqlAuditor = require('./graphqlAuditor');
const concurrencyAuditor = require('./concurrencyAuditor');
const complianceMapper = require('./complianceMapper');
const vibeSecurityAuditor = require('./vibeSecurityAuditor');
const cveVerifier = require('./cveVerifier');
const oastAuditor = require('./oastAuditor');
const astReachability = require('./astReachability');
const cloudMetadataAuditor = require('./cloudMetadataAuditor');
const sqliTimingAuditor = require('./sqliTimingAuditor');
const massAssignmentAuditor = require('./massAssignmentAuditor');
const secondOrderAuditor = require('./secondOrderAuditor');
const openapiFuzzer = require('./openapiFuzzer');
const subdomainTakeoverAuditor = require('./subdomainTakeoverAuditor');
const jwtKeyConfusionAuditor = require('./jwtKeyConfusionAuditor');
const endpointHarvester = require('./endpointHarvester');

// Frontier Vectors
const httpSmugglingAuditor = require('./httpSmugglingAuditor');
const polyglotSstiAuditor = require('./polyglotSstiAuditor');
const prototypeGadgetAuditor = require('./prototypeGadgetAuditor');
const graphqlBatchAuditor = require('./graphqlBatchAuditor');
const cswshAuditor = require('./cswshAuditor');
const dependencyConfusionAuditor = require('./dependencyConfusionAuditor');
const webCacheAuditor = require('./webCacheAuditor');
const oauthPkceAuditor = require('./oauthPkceAuditor');
const businessLogicAuditor = require('./businessLogicAuditor');
const targetWorkspace = require('./targetWorkspace');


// Multi-Layer AppSec Pipelines
const deepSpiderPipeline = require('./deepSpiderPipeline');
const bolaLifecyclePipeline = require('./bolaLifecyclePipeline');
const reachabilityProofPipeline = require('./reachabilityProofPipeline');
const blindDetectionPipeline = require('./blindDetectionPipeline');
const secondOrderPipeline = require('./secondOrderPipeline');
const exposureFunnel = require('./exposureFunnel');

// 6 State-of-the-Art Recon Modules
const subdomainDiscovery = require('./subdomainDiscovery');
const techFingerprint = require('./techFingerprint');
const sensitiveFiles = require('./sensitiveFiles');
const bannerGrabber = require('./bannerGrabber');
const visualProof = require('./visualProof');
const tlsAuditor = require('./tlsAuditor');

module.exports = {
  ...advisory,
  ...perimeter,
  ...sessionProbe,
  ...domAuditor,
  ...redteam,
  ...auditorSuite,
  ...accountAutomation,
  ...headersAuditor,
  ...canaryAuditor,
  ...semanticRouter,
  ...authMatrixAuditor,
  ...patchGenerator,
  ...jwtAuditor,
  ...throttlingAuditor,
  ...dualSessionAuditor,
  ...graphqlAuditor,
  ...concurrencyAuditor,
  ...complianceMapper,
  ...vibeSecurityAuditor,
  ...cveVerifier,
  ...oastAuditor,
  ...astReachability,
  ...cloudMetadataAuditor,
  ...sqliTimingAuditor,
  ...massAssignmentAuditor,
  ...secondOrderAuditor,
  ...openapiFuzzer,
  ...subdomainTakeoverAuditor,
  ...jwtKeyConfusionAuditor,
  ...endpointHarvester,
  ...httpSmugglingAuditor,
  ...polyglotSstiAuditor,
  ...prototypeGadgetAuditor,
  ...graphqlBatchAuditor,
  ...cswshAuditor,
  ...dependencyConfusionAuditor,
  ...webCacheAuditor,
  ...oauthPkceAuditor,
  ...businessLogicAuditor,
  ...targetWorkspace,
  ...deepSpiderPipeline,
  ...bolaLifecyclePipeline,
  ...reachabilityProofPipeline,
  ...blindDetectionPipeline,
  ...secondOrderPipeline,
  ...exposureFunnel,
  ...subdomainDiscovery,
  ...techFingerprint,
  ...sensitiveFiles,
  ...bannerGrabber,
  ...visualProof,
  ...tlsAuditor,
  // 2026-12-27 research roadmap: exported by explicit name, never spread (their own names are generic)
  correlateAttackChains: require('./attackChains').correlate,
  auditOidcDiscovery: require('./oidcAuditor').auditOidcDiscovery,
  evaluateOidcConfig: require('./oidcAuditor').evaluateConfig,
  auditCookieIsolation: require('./cookieIsolationAuditor').auditCookieIsolation,
  evaluateSetCookies: require('./cookieIsolationAuditor').evaluateSetCookies,
  buildPromptInjectionProbes: require('./promptInjectionAuditor').buildProbes,
  evaluatePromptInjection: require('./promptInjectionAuditor').evaluate,
  auditPolicyQuality: require('./policyQualityAuditor').auditPolicyQuality,
  evaluatePolicies: require('./policyQualityAuditor').evaluatePolicies,
  auditApiVersions: require('./apiVersionAuditor').auditApiVersions,
  auditTokenRandomness: require('./tokenRandomnessAuditor').auditTokenRandomness,
  evaluateTokenSamples: require('./tokenRandomnessAuditor').evaluateSamples,
  auditWebauthn: require('./webauthnAuditor').auditWebauthn,
  evaluateBrowserBehavior: require('./browserBehaviorAuditor').evaluate,
  auditBrowserBehavior: require('./browserBehaviorAuditor').auditBrowserBehavior,   // the director's client-side stage calls this (was unexported → "in-browser behaviour: not wired")
  auditSessionLifecycle: require('./sessionLifecycleAuditor').auditSessionLifecycle,
  auditSseStreams: require('./sseAuditor').auditSseStreams,
  auditRefreshTokens: require('./refreshTokenAuditor').auditRefreshTokens,
  auditUploads: require('./uploadAuditor').auditUploads,
  auditDataRetention: require('./dataRetentionAuditor').auditDataRetention,
  auditCsrf: require('./csrfAuditor').auditCsrf,
  auditEnumeration: require('./enumerationAuditor').auditEnumeration,
  auditPasswordReset: require('./passwordResetAuditor').auditPasswordReset,
  auditPathTraversal: require('./pathTraversalAuditor').auditPathTraversal,
  auditKnownVulnLibs: require('./knownVulnLibsAuditor').auditKnownVulnLibs,
  // engagements (owner-only open/close via server) and the client report / retest (read-only)
  listEngagements: require('./engagement').list,
  getEngagement: require('./engagement').get,
  engagementAuthorises: require('./engagement').authorises,
  buildReport: require('./report').buildReport,
  reportMarkdown: (t, o) => require('./report').toMarkdown(require('./report').buildReport(t, o)),
  retestTarget: require('./report').retest,
  reconPlan: require('./director').plan,
  reconRun: require('./director').run,
  // P1: the recon training dataset, the policy model, and the vulnerable sandbox (docs/SECURITY-RECON-MODEL-PLAN.md)
  datasetStats: require('./reconDataset').stats,
  buildDataset: require('./reconDataset').buildDataset,
  trainReconModel: (opts) => { const m = require('./reconModel'); const rows = require('./reconDataset').buildDataset(); const model = m.train(rows, opts); m.save(model); return m.status(); },
  reconModelStatus: require('./reconModel').status,
  rankReconModules: (state) => require('./reconModel').rankModules(require('./reconModel').load() || { perModule: {} }, state),
};
