import { describe, it, expect, vi } from 'vitest';
const { syncAll } = require('../scripts/gb-sync-all');
const image = 'wvdstoep/ghost-browser:v674';
const browser = (namespace, current = 'wvdstoep/ghost-browser:v673', replicas = 1) => ({ metadata: { namespace, name: 'ghost-browser' }, spec: { replicas, template: { spec: { serviceAccountName: 'ghost-browser', containers: [{ name: 'ghost-browser', image: current }] } } } });
const host = { metadata: { namespace: 'byon-cp-test', name: 'byon-test' }, spec: { template: { spec: { containers: [{ name: 'k3s', image: 'k3s' }] } } } };
function mock(root, nested = [], busy = 0) {
  return vi.fn(args => {
    if (args.includes('get')) return JSON.stringify({ items: args.includes('--') ? nested : root });
    if (args.includes('node')) return JSON.stringify({ busy });
    return '';
  });
}
describe('all installed Ghost Browser releases', () => {
  it('discovers platform browsers and every hosted cluster without hardcoded tenants', () => {
    const run = mock([browser('pod-test'), host], [browser('ghost-browser')]);
    expect(syncAll(image, run, () => {})).toBe(true);
    const updates = run.mock.calls.map(([a]) => a).filter(a => a.includes('set'));
    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual(expect.arrayContaining(['byon-cp-test', 'deployment/byon-test', 'k3s', 'kubectl', 'ghost-browser']));
  });
  it('leaves current, stopped and busy browsers alone', () => {
    const run = mock([browser('current', image), browser('stopped', undefined, 0), browser('busy')], [], 1);
    syncAll(image, run, () => {});
    expect(run.mock.calls.some(([a]) => a.includes('set'))).toBe(false);
  });
  it('fails closed on readiness errors and continues other tenants', () => {
    const run = mock([browser('broken'), browser('healthy')]);
    run.mockImplementationOnce(() => JSON.stringify({ items: [browser('broken'), browser('healthy')] })).mockImplementationOnce(() => { throw Error('unreachable'); });
    expect(syncAll(image, run, () => {})).toBe(false);
    expect(run.mock.calls.filter(([a]) => a.includes('set'))).toHaveLength(1);
  });
  it('rejects non-release images before contacting a cluster', () => {
    const run = vi.fn();
    expect(() => syncAll('untrusted:latest', run)).toThrow('Invalid release image');
    expect(run).not.toHaveBeenCalled();
  });
  it.each(['ImagePullBackOff', 'CrashLoopBackOff', null])('recovers only a browser blocked on image pull: %s', reason => {
    const dep = browser('unavailable');
    dep.status = { availableReplicas: 0 };
    dep.spec.selector = { matchLabels: { app: 'ghost-browser' } };
    const run = mock([dep], [], 1);
    run.mockImplementationOnce(() => JSON.stringify({ items: [dep] })).mockImplementationOnce(() => JSON.stringify({ items: reason ? [{ status: { containerStatuses: [{ state: { waiting: { reason } } }] } }] : [] }));
    syncAll(image, run, () => {});
    expect(run.mock.calls.some(([a]) => a.includes('set'))).toBe(reason === 'ImagePullBackOff');
  });
  it('delivers the signed release to an owned cluster before switching, never a pull that must fail first', () => {
    const run = mock([browser('pod-test'), host], [browser('ghost-browser')]);
    const order = [];
    run.mockImplementation(args => {
      order.push(args.includes('--') ? 'hosted:' + args[args.indexOf('kubectl') + 3] : 'platform:' + args[2]);
      if (args.includes('get')) return JSON.stringify({ items: args.includes('--') ? [browser('ghost-browser')] : [browser('pod-test'), host] });
      if (args.includes('node')) return JSON.stringify({ busy: 0 });
      return '';
    });
    const importImage = vi.fn(() => order.push('import'));
    expect(syncAll(image, run, () => {}, importImage)).toBe(true);
    // 2026-11-21: the importer (prePullImage) also gets the deployment and the runner, for the cluster's own pull pod
    expect(importImage).toHaveBeenCalledWith(image, expect.arrayContaining(['byon-cp-test', 'k3s', 'kubectl']), expect.objectContaining({ dep: expect.any(Object), run: expect.any(Function) }));
    const hosted = run.mock.calls.map(([a]) => a).filter(a => a.includes('--'));
    expect(hosted.some(a => a.includes('set'))).toBe(false);
    const patch = hosted.find(a => a.includes('patch'));
    expect(JSON.parse(patch.at(-1)).spec.template.spec.containers[0]).toEqual({ name: 'ghost-browser', image, imagePullPolicy: 'IfNotPresent' });
    expect(order.indexOf('import')).toBeLessThan(order.indexOf('hosted:patch'));
    // the platform's own browser keeps its rolling set image (its image is ctr-imported by the build)
    expect(run.mock.calls.some(([a]) => !a.includes('--') && a.includes('set'))).toBe(true);
  });
  it('reports a dedicated cluster discovery failure', () => {
    const run = mock([host]);
    run.mockImplementationOnce(() => JSON.stringify({ items: [host] })).mockImplementationOnce(() => { throw Error('offline'); });
    expect(syncAll(image, run, () => {})).toBe(false);
  });
});

// Security audit 2026-12-27: the recorder Role was bound to the namespace's `default` account, which every app in an
// account's namespace runs as. A browser still on `default` moves to its own account in the release roll.
describe('the browser moves to its own service account in the roll', () => {
  const { recorderIdentity, GB_SERVICE_ACCOUNT } = require('../scripts/gb-sync-all');
  const legacy = (namespace, current = 'wvdstoep/ghost-browser:v673') => { const d = browser(namespace, current); delete d.spec.template.spec.serviceAccountName; return d; };
  const calls = (run) => run.mock.calls.map(([a, input]) => ({ a, input }));

  it('applies the account, Role and binding first, then ONE paused roll switching image and account together', () => {
    const run = mock([legacy('pod-test')]);
    expect(syncAll(image, run, () => {})).toBe(true);
    const seq = calls(run).map(({ a }) => (a[0] === '-n' ? a.slice(2) : a).join(' '));
    const at = (s) => seq.findIndex((x) => x.startsWith(s));
    expect(at('apply -f -')).toBeGreaterThan(-1);
    expect(at('apply -f -')).toBeLessThan(at('rollout pause'));
    expect(at('rollout pause')).toBeLessThan(at('set image'));
    expect(at('set image')).toBeLessThan(at('set serviceaccount deployment/ghost-browser ghost-browser'));
    expect(at('set serviceaccount')).toBeLessThan(at('rollout resume'));
    expect(at('rollout resume')).toBeLessThan(at('rollout status'));
    const applied = JSON.parse(calls(run).find(({ a }) => a.includes('apply')).input);
    expect(applied.items.map((o) => o.kind)).toEqual(['ServiceAccount', 'Role', 'RoleBinding']);
    expect(applied.items.every((o) => o.metadata.namespace === 'pod-test')).toBe(true);
  });

  it('moves an already-current browser too (same image, no account yet), but never one that is busy', () => {
    const run = mock([legacy('current', image)]);
    syncAll(image, run, () => {});
    expect(calls(run).some(({ a }) => a.includes('serviceaccount'))).toBe(true);
    const busy = mock([legacy('busy', image)], [], 1);
    syncAll(image, busy, () => {});
    expect(calls(busy).some(({ a }) => a.includes('apply') || a.includes('serviceaccount'))).toBe(false);
  });

  it('leaves a browser that already has its account and the release alone', () => {
    const run = mock([browser('done', image)]);
    syncAll(image, run, () => {});
    expect(calls(run).some(({ a }) => a.includes('apply') || a.includes('set') || a.includes('pause'))).toBe(false);
  });

  it('resumes the deployment even when the switch fails, so a browser is never left paused', () => {
    const run = mock([legacy('pod-test')]);
    const base = run.getMockImplementation();
    run.mockImplementation((args, input) => { if (args.includes('image')) throw Error('refused'); return base(args, input); });
    expect(syncAll(image, run, () => {})).toBe(false);
    expect(calls(run).some(({ a }) => a.includes('resume'))).toBe(true);
  });

  it('binds the recorder Role to the browser account only, never to default, and reads only its own deployment', () => {
    const [sa, role, rb] = recorderIdentity('pod-x');
    expect(sa.metadata.name).toBe(GB_SERVICE_ACCOUNT);
    expect(rb.subjects).toEqual([{ kind: 'ServiceAccount', name: 'ghost-browser', namespace: 'pod-x' }]);
    expect(role.rules.find((r) => r.apiGroups[0] === 'apps').resourceNames).toEqual(['ghost-browser']);
    expect(role.rules.some((r) => r.resources.includes('secrets'))).toBe(false);
  });
});

describe('immediate delivery and the owned-cluster admission rule (owner 2026-12-27)', () => {
  const g = require('../scripts/gb-sync-all');
  it('owned clusters take a release at once by default: no night window', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'scripts', 'gb-sync-all.js'), 'utf8');
    expect(src).toMatch(/process\.env\.GB_NESTED_HOURS \|\| '0-24'/);
  });
  it('an owned cluster gets the admission rule once per pass, a platform browser does not', () => {
    const run = mock([browser('pod-test', image), host], [browser('ghost-browser', image)]);
    g.syncAll(image, run, () => {});
    const applies = run.mock.calls.filter(([a, input]) => a.includes('apply') && input && input.includes('ValidatingAdmissionPolicy'));
    expect(applies).toHaveLength(1);
    expect(applies[0][0]).toEqual(expect.arrayContaining(['byon-cp-test', 'k3s', 'kubectl']));
  });
  it('the rule refuses everything but the recorder Job, and only for the browser account', () => {
    const [p, b] = g.recorderAdmission();
    expect(p.spec.matchConditions[0].expression).toMatch(/endsWith\(':ghost-browser'\)/);
    const all = p.spec.validations.map((v) => v.expression).join(' ');
    for (const s of ['ghost-browser-recorder', 'automountServiceAccountToken == false', "startsWith('wvdstoep/ghost-browser:v')", '!has(c.command)', '!has(e.valueFrom)', 'has(v.emptyDir)', 'hostNetwork', 'initContainers']) expect(all).toContain(s);
    expect(b.spec).toEqual({ policyName: 'gb-recorder-jobs', validationActions: ['Deny'] });
  });
});
