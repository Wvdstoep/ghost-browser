// build-vm.test.js — the pipeline builds on a rented VM, not on the server customers use (2026-11-21).
//
// Builds ran on the production node, on the disk etcd shares; with an image copy on top, etcd waited 1-3 s per write
// and k3s restarted (2026-10-02, 11-04, 11-21). deploy.sh's dk() now points every build's Docker command at a VM that
// scripts/build-vm.sh rents per pipeline and deletes after it, and builds here only when no VM can be had.
// Measured live on 2026-11-21: a cpx42 in hel1 was ready in 71 s, built an image (8 cpus, 16 GB) and was deleted.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const deploy = read('scripts/deploy.sh');
const vm = read('scripts/build-vm.sh');
const ci = read('.gitlab-ci.yml');
const watch = read('ops/host/bin/node-pressure-watch.sh');

describe('deploy.sh builds through dk', () => {
  it('every Docker command of a build goes through dk; only dk and the containerd import call this server\'s docker', () => {
    const lines = deploy.split('\n').filter((l) => /sudo (env DOCKER_HOST=\S+ )?docker /.test(l));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\s+if \[ "\$BUILD_DOCKER_HOST" != local \]; then sudo env DOCKER_HOST="\$BUILD_DOCKER_HOST" docker "\$@"; else sudo docker "\$@"; fi$/);
    // the import pulls what the build pushed onto THIS server and saves it here: a VM's newer Docker saved a format
    // this containerd refused ("ctr: unrecognized image format", pipeline 2901)
    expect(lines[1]).toMatch(/sudo docker pull -q "\$image"/);
    // only asks which image the name holds: one that is already in the node gets a second name, not a second copy
    expect(lines[2]).toMatch(/id=\$\(sudo docker image inspect -f '\{\{\.Id\}\}' "\$image"/);
    expect(lines[3]).toMatch(/if sudo docker save "\$image" \| node/);
    expect((deploy.match(/\bdk (build|buildx|push|tag|run|save|inspect|image|builder|rm|exec|logs|container) /g) || []).length).toBeGreaterThan(30);
  });
  it('rents the VM only in the pipeline, and builds here when it cannot be had', () => {
    expect(deploy).toMatch(/if \[ -n "\$\{CI:-\}" \] && \[ -z "\$\{BUILD_VM_OFF:-\}" \] && \[ -f "\$BUILD_VM_SH" \]; then\n\s+BUILD_DOCKER_HOST=\$\(bash "\$BUILD_VM_SH" up [^\n]*\|\| BUILD_DOCKER_HOST=local/);
    // the path is absolute: inside ( cd <service> && dk build ) a relative one found nothing, and the build ran on
    // the server without a word (pipeline 2905); a fallback in the pipeline always says why
    expect(deploy).toMatch(/BUILD_VM_SH="\$\(cd "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)" && pwd\)\/build-vm\.sh"/);
    expect(deploy).toMatch(/\[ -n "\$\{CI:-\}" \] && echo "  ⚠️  building on this server: /);
    expect(deploy).toMatch(/no build VM [^\n]*building on this server/);
  });
  it('an image copied into the node is paced (an unpaced import restarted k3s on 2026-11-04)', () => {
    expect(deploy).toMatch(/sudo docker save "\$image" \| node "\$BASE_DIR\/ghost-browser\/scripts\/throttle-stream\.js" 40 \| sudo ctr/);
  });
  it('an image built on the VM is pushed before the server pulls it for the import (2902-2903 imported the previous release)', () => {
    expect(deploy).toMatch(/dk push -q "\$image" >\/dev\/null \|\| \{[^}]*return 1; \}\n\s+sudo docker pull -q "\$image" >\/dev\/null \|\| \{[^}]*return 1; \}/);
  });
  it('the VM address is kept for the whole run, also for builds in a subshell', () => {
    expect(deploy).toMatch(/\[ -s "\/tmp\/build-vm-host-\$\$" \] && BUILD_DOCKER_HOST=\$\(cat "\/tmp\/build-vm-host-\$\$"\)/);
    expect(deploy).toMatch(/echo "\$BUILD_DOCKER_HOST" > "\/tmp\/build-vm-host-\$\$"/);
  });
  it('both deploy jobs delete the VM afterwards, also when they failed', () => {
    for (const job of ['\ndeploy:\n', '\nmanual-deploy:\n']) {
      const start = ci.indexOf(job); const body = ci.slice(start, ci.indexOf('\n\n', start + job.length + 200) > 0 ? start + 1500 : undefined);
      expect(body).toMatch(/after_script:\n {4}- bash scripts\/build-vm\.sh down \|\| true/);
    }
  });
});

describe('build-vm.sh', () => {
  it('rents the type chosen in Admin (cx43 when the platform cannot be asked) in Helsinki, from the Docker image, labelled as a build VM', () => {
    expect(vm).toMatch(/TYPE=\$\{BUILD_VM_TYPE:-\}/);
    expect(vm).toMatch(/\[ -n "\$TYPE" \] \|\| TYPE=\$\(chosen_type\)/);
    expect(vm).toMatch(/\[\[ "\$t" =~ \^\[a-z\]\{2,4\}\[0-9\]\{1,3\}\$ \]\] && echo "\$t" \|\| echo cx43/);
    expect(vm).toMatch(/curl -s -m 10 -H @"\$hdr" "\$\{REPORT_URL\}\/config"/);
    expect(vm).toMatch(/report event=catalog "location=\$LOCATION" "types=\$types"/);
    expect(vm).toMatch(/LOCATION=\$\{BUILD_VM_LOCATION:-hel1\}/);
    expect(vm).toMatch(/IMAGE=\$\{BUILD_VM_IMAGE:-docker-ce\}/);
    expect(vm).toMatch(/"labels":\{"purpose":"build","created"/);
  });
  it('lets only this server in, over SSH, with its own key and a pinned host key', () => {
    expect(vm).toMatch(/"rules":\[\{"direction":"in","protocol":"tcp","port":"22","source_ips":\[sys\.argv\[2\]\+"\/32"\]\}\]/);
    expect(vm).toMatch(/StrictHostKeyChecking yes/);
    expect(vm).toMatch(/IdentitiesOnly yes/);
  });
  it('never puts the Hetzner token on a command line', () => {
    expect(vm).toMatch(/printf 'Authorization: Bearer %s\\n' "\$TOKEN" > "\$hdr"/);
    expect(vm).toMatch(/-H @"\$hdr"/);
    expect(vm).not.toMatch(/-H "Authorization: Bearer \$/);
  });
  it('reuses a live VM, deletes it on down, and sweeps any build VM older than its limit', () => {
    expect(vm).toMatch(/if alive; then\n[\s\S]{0,500}echo "ssh:\/\/build-vm"; return 0\n\s+fi/);
    expect(vm).toMatch(/hc DELETE "\/servers\/\$1"/);
    expect(vm).toMatch(/label_selector=purpose%3Dbuild/);
    expect(vm).toMatch(/MAX_AGE_MIN=\$\{BUILD_VM_MAX_AGE_MIN:-120\}/);
  });
  it('scripts that run on Linux keep LF line endings, also from a Windows checkout ("env: bash\\r", 2026-11-21)', () => {
    const ga = readFileSync(new URL('../../.gitattributes', import.meta.url), 'utf8');
    expect(ga).toMatch(/^\*\.sh text eol=lf$/m);
    expect(ga).toMatch(/^ops\/host\/\*\* text eol=lf$/m);
    expect(ga).toMatch(/^ghost-browser\/scripts\/\*\.js text eol=lf$/m);
  });
  /* 2026-11-21: Hetzner bills every started hour, so a VM deleted after a 7-minute build threw 53 paid minutes away. */
  it('keeps the VM warm after a pipeline while more than 6 minutes of its paid hour are left; the next pipeline reuses it', () => {
    expect(vm).toMatch(/KEEP_MARGIN_MIN=\$\{BUILD_VM_KEEP_MARGIN_MIN:-6\}/);
    expect(vm).toMatch(/if \[ "\$left" -gt \$\(\( KEEP_MARGIN_MIN \* 60 \)\) \]; then\n\s+rm -f "\$STATE\/busy"/);
    expect(vm).toMatch(/text=reused by pipeline #\$\{CI_PIPELINE_ID:-manual\}: no rent, build cache warm/);
  });
  it('the paid hour is counted from the VM\'s own creation: 7 min in, it is paid until minute 60; 61 min in, until 120', () => {
    const fn = vm.slice(vm.indexOf('paid_until() {'), vm.indexOf('\n}\n', vm.indexOf('paid_until() {')) + 3);
    const run = (age) => Number(execFileSync('bash', ['-c', `${fn}\nc=$(( $(date +%s) - ${age} )); echo $(( $(paid_until $c) - c ))`], { encoding: 'utf8' }).trim());
    expect(run(7 * 60)).toBe(3600);
    expect(run(61 * 60)).toBe(7200);
  });
  it('a busy VM is never reaped or swept; an idle one goes just before its next hour; a stuck one (busy over the limit) goes anyway', () => {
    expect(vm).toMatch(/if \[ -s "\$STATE\/busy" \] && ! busy_stuck; then return 0; fi/);
    expect(vm).toMatch(/-le \$\(\( KEEP_MARGIN_MIN \* 60 \)\) \] \|\| busy_stuck; then down_locked; fi/);
    expect(vm).toMatch(/if str\(s\["id"\]\)==cur: continue/);                 // the sweep leaves the warm VM to reap
    expect(vm).toMatch(/live\(\) \{ reap \|\| true;/);                         // checked every minute by the host watchdog
  });
  /* 2026-11-21: "HTTP 412 resource_unavailable: error during placement" for cx43 in hel1; pipelines 2911 and 2912
     built on the server. Tested live: BUILD_VM_LOCATION=sin answered 422 and the script rented cx43 in hel1. */
  it('sold out (412) or not offered (422): the next location, then a comparable type, before the server builds', () => {
    const fn = vm.slice(vm.indexOf('candidates() {'), vm.indexOf('\n}\n', vm.indexOf('candidates() {')) + 3);
    const list = execFileSync('bash', ['-c', `${fn}\nTYPE=cx43 LOCATION=hel1; candidates`], { encoding: 'utf8' }).trim().split(/\s+/);
    expect(list.slice(0, 4)).toEqual(['cx43@hel1', 'cx43@fsn1', 'cx43@nbg1', 'cx53@hel1']);
    expect(new Set(list).size).toBe(list.length);
    expect(list).toHaveLength(12);
    expect(vm).toMatch(/case "\$code" in 412\) tried="[^"]*sold out" ;; 422\) tried="[^"]*not offered" ;; \*\) return 1 ;; esac/);
    // the Build VMs page: the note stays on the run's row; a failed rent shows the type chosen in Admin, not the last tried
    expect(vm).toMatch(/"note=\$\{tried:\+Not available first:\$tried\}"/);
    expect(vm).toMatch(/report event=failed-up "type=\$\{w%@\*\}" "location=\$\{w#\*@\}"/);
    expect(vm).toMatch(/tr -s '\\n\\t ' ' '/);    // the whole error on one line, not "}"
  });
  it('set to "this server" in Admin, up rents nothing (not even a warm VM) and the pipeline builds on the server', () => {
    expect(vm).toMatch(/up\(\) \{\n\s+exec 9>"\$STATE\/lock"; flock -w 600 9\n\s+if \[ "\$\(build_mode\)" = server \]; then say "turned off in Admin -> Build VMs: building on this server"; return 1; fi\n\s+if alive; then/);
    // only an explicit "server" turns it off; an unreachable platform keeps renting
    const fn = vm.slice(vm.indexOf('build_mode() {'), vm.indexOf('\n}\n', vm.indexOf('build_mode() {')) + 3);
    expect(execFileSync('bash', ['-c', `${fn}\nbuild_mode`], { encoding: 'utf8' }).trim()).toBe('vm');
  });
  /* 2026-11-21, pipeline 2921: Google's Android repository answered 404 to the rented VM's address (203.0.113.10) and
     200 to this server; the Ghost Browser console could not resolve the Android Gradle plugin. */
  it('a VM that cannot fetch what builds need is deleted and another rented (a new address), three tries', () => {
    expect(vm).toMatch(/REACH_URLS=\$\{BUILD_VM_REACH_URLS:-"https:\/\/dl\.google\.com\/dl\/android\/maven2\/[^"]*registry-1\.docker\.io\/v2\/"\}/);
    expect(vm).toMatch(/if alive; then\n\s+local blocked; blocked=\$\(reaches\)\n\s+if \[ -n "\$blocked" \]; then[\s\S]{0,400}down_locked; return 2/);
    expect(vm).toMatch(/rc=1; for try in 1 2 3; do up; rc=\$\?; \[ "\$rc" -eq 2 \] \|\| break; done/);
    expect(vm).toMatch(/case \\"\\\$c\\" in 200\|401\) ;;/);   // the registry answers 401 without a login: reachable
  });
  it('the server watchdog sweeps every 15 minutes and reports a VM left running', () => {
    expect(watch).toMatch(/build-vm\.sh sweep/);
    expect(watch).toMatch(/report build-vm warn "A rented build VM is still running"/);
    expect(watch).toMatch(/build-vm\.sh leftover 180/);
  });
  /* 2026-12-31: four pipelines in a row reused one VM; at 3 hours the owner's phone said it could not be deleted, while
     it was in use and kept warm. */
  it('a VM in use or kept warm is no leftover, however old; one nothing uses, or a stuck one, is', () => {
    const part = (n) => vm.slice(vm.indexOf(`\n${n}() {`), vm.indexOf('\n}\n', vm.indexOf(`\n${n}() {`)) + 3);
    const run = (current, busy) => execFileSync('bash', ['-c', `STATE=$(mktemp -d); MAX_AGE_MIN=120; P=python3; $P -c '' 2>/dev/null || P=python; py() { $P -c "$@"; }
${part('busy_stuck')}${part('leftover')}
status() { echo '[{"id":7,"name":"build-a","minutes":185},{"id":8,"name":"build-b","minutes":20}]'; }
${current ? `echo "${current} 1.2.3.4 build-a 1" > $STATE/current` : ''}
${busy ? `echo "3140 $(( $(date +%s) - ${busy} * 60 ))" > $STATE/busy` : ''}
leftover 180`], { encoding: 'utf8' }).trim();
    expect(run(7, 0)).toBe('');                          // kept warm
    expect(run(7, 10)).toBe('');                         // a pipeline builds on it
    expect(run('', 0)).toBe('build-a (185 min)');        // nothing uses it
    expect(run(7, 130)).toBe('build-a (185 min)');       // its pipeline died
  });
  it('a VM that is already gone (404) counts as deleted, and a failed delete is tried three times', () => {
    const fn = vm.slice(vm.indexOf('remove_vm() {'), vm.indexOf('\n}\n', vm.indexOf('remove_vm() {')) + 3);
    const run = (code) => execFileSync('bash', ['-c', `STATE=$(mktemp -d); sleep() { :; }; hc() { echo x >> $STATE/n; echo ${code} > $STATE/hc.code; [ ${code} = 200 ]; }
${fn}
remove_vm 7 && r=gone || r=failed; echo "$r $(wc -l < $STATE/n | tr -d ' ')"`], { encoding: 'utf8' }).trim();
    expect(run(200)).toBe('gone 1'); expect(run(404)).toBe('gone 1'); expect(run(500)).toBe('failed 3');
    expect(vm.match(/if remove_vm "\$id"/g)).toHaveLength(2);
  });
});
