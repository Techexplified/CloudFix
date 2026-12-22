import { route, assumeTrustedRoute } from '@forge/api';
import { jira, paginate, safely } from '../jira';
import {
  makeFinding, makeRule, unavailableArea, plural, normalizeName, comparison, findingId, snapshotLacks,
  uniqueObjects, adminPath,
} from './common';

const CATEGORY = 'Permission & group validation';
const USER_BATCH = 50;
// Permissions whose loss stops people from doing everyday work.
const CORE_PERMISSIONS = new Set([
  'BROWSE_PROJECTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES', 'ASSIGN_ISSUES',
  'ASSIGNABLE_USER', 'RESOLVE_ISSUES', 'ADD_COMMENTS', 'ADMINISTER_PROJECTS',
]);

const label = (p) => String(p || '').replace(/_/g, ' ').toLowerCase();
const lower = (v) => String(v || '').trim().toLowerCase();

// Holder types compared by name; the others are compared by type only.
const NAMED_HOLDERS = ['group', 'projectrole'];
const dcGrantKey = (g) => {
  const type = lower(g.holderType);
  return `${g.permission}|${type}|${NAMED_HOLDERS.includes(type) ? lower(g.holder) : ''}`;
};
// Jira Cloud creates its own default groups, usually with the site name as a suffix
// (for example jira-admins-acme). Data Center defaults are matched to them.
const DEFAULT_GROUP_ALIASES = {
  'jira-administrators': ['jira-admins', 'site-admins', 'administrators'],
  'jira-software-users': ['jira-users'],
  'jira-users': ['jira-software-users'],
  'jira-servicedesk-users': ['jira-servicemanagement-users'],
  'jira-servicemanagement-users': ['jira-servicedesk-users'],
  'jira-core-users': ['jira-work-management-users', 'jira-users'],
  'jira-work-management-users': ['jira-core-users'],
};

/**
 * Finds the Cloud group for a Data Center group name: the same name first,
 * then a Cloud default group that replaces a Data Center default one.
 * Returns { name, alias } or null.
 */
export function matchCloudGroup(dcName, cloudNames) {
  const k = lower(dcName);
  if (cloudNames.has(k)) return { name: k, alias: false };
  if (!DEFAULT_GROUP_ALIASES[k]) return null;
  const all = [...cloudNames];
  for (const base of [k, ...DEFAULT_GROUP_ALIASES[k]]) {
    if (base !== k && cloudNames.has(base)) return { name: base, alias: true };
    const hit = all.filter((n) => n.startsWith(`${base}-`)).sort()[0];
    if (hit) return { name: hit, alias: true };
  }
  return null;
}

const describeDcGrant = (g) => `${label(g.permission)} → ${g.holderType}${g.holder ? ` "${g.holder}"` : ''}`;

export async function runPermissionCheck({ deadline, snapshot = null }) {
  const unavailable = [];
  const limitations = [];
  const rules = [];
  const findings = [];
  const cmp = comparison();

  const schemesRes = await safely(
    () => jira(route`/rest/api/3/permissionscheme?expand=permissions,group,user,projectRole`),
    (e) => unavailable.push(unavailableArea('Permission schemes', e)),
  );
  const schemes = schemesRes ? (schemesRes.permissionSchemes || []) : null;

  const groupRes = await safely(
    () => paginate((s, m) => route`/rest/api/3/group/bulk?startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    (e) => unavailable.push(unavailableArea('Groups', e)),
  );
  const groups = groupRes ? groupRes.items : [];
  const groupsComplete = Boolean(groupRes && !groupRes.truncated);
  if (groupRes && groupRes.truncated) limitations.push(`Only ${groups.length} of ${groupRes.total} groups were read before the time limit, so missing-group results were skipped.`);
  const groupIds = new Set(groups.map((g) => g.groupId));
  const groupNames = new Set(groups.map((g) => lower(g.name)));
  const groupNameById = new Map(groups.map((g) => [g.groupId, g.name]));

  if (!schemes) {
    rules.push(makeRule('Permissions', 'Granted groups exist', 0, 0, [], true));
  } else {
    const grants = schemes.flatMap((s) => (s.permissions || []).map((p) => ({
      scheme: s.name, schemeId: s.id, permission: p.permission, holder: p.holder || {},
    })));
    // The schemes a list of grants belongs to, as affected objects.
    const schemeObjects = (list, unit) => uniqueObjects(list, (g) => ({ kind: 'PS', name: g.scheme, path: adminPath.scheme(g.schemeId), unit }));

    // 1. Grants to groups that do not exist.
    const groupGrants = grants.filter((g) => g.holder.type === 'group');
    const missing = groupsComplete ? groupGrants.filter((g) => {
      const id = g.holder.value || (g.holder.group && g.holder.group.groupId);
      const name = g.holder.parameter || (g.holder.group && g.holder.group.name);
      return !(id && groupIds.has(id)) && !(name && groupNames.has(lower(name)));
    }) : [];
    if (missing.length) {
      const names = [...new Set(missing.map((g) => g.holder.parameter || g.holder.value))];
      const f = makeFinding({
        prefix: 'PRM',
        key: 'permission:missing-group',
        title: 'Permission schemes grant access to groups that do not exist',
        severity: 'High',
        category: CATEGORY,
        type: 'Missing group',
        scope: `${plural(names.length, 'group')} · ${plural(new Set(missing.map((g) => g.scheme)).size, 'scheme')}`,
        detections: missing.length,
        impact: 'People who should have these permissions do not get them, because the group was not created or synced in Cloud.',
        evidence: missing.map((g) => `${g.scheme} · ${label(g.permission)} → group "${g.holder.parameter || g.holder.value}"`),
        objects: [
          ...uniqueObjects(missing, (g) => ({ kind: 'GR', name: g.holder.parameter || g.holder.value, missing: true, unit: 'grant' })),
          ...schemeObjects(missing, 'grant'),
        ],
        result: 'Group not found in Cloud',
        recommendation: 'Create or sync the groups (for example through your identity provider), or replace the grants with existing groups or project roles.',
        explanation: `${plural(names.length, 'group')} used in permission schemes could not be found on the site.`,
      });
      findings.push(f);
      rules.push(makeRule('Permissions', 'Granted groups exist', groupGrants.length, missing.length, [f.id]));
    } else {
      rules.push(makeRule('Permissions', 'Granted groups exist', groupGrants.length, 0, [], !groupsComplete));
    }

    // 2. Anonymous access.
    const anonymous = grants.filter((g) => g.holder.type === 'anyone');
    if (anonymous.length) {
      const browse = anonymous.some((g) => g.permission === 'BROWSE_PROJECTS');
      const f = makeFinding({
        prefix: 'PRM',
        key: 'permission:anonymous',
        title: 'Permission schemes grant access to anyone (anonymous users)',
        severity: browse ? 'High' : 'Medium',
        category: CATEGORY,
        type: 'Anonymous access',
        scope: `${plural(anonymous.length, 'grant')} · ${plural(new Set(anonymous.map((g) => g.scheme)).size, 'scheme')}`,
        detections: anonymous.length,
        impact: browse
          ? 'If public access is enabled for the site, anyone on the internet can browse issues in projects using these schemes.'
          : 'Anonymous users are given permissions that are usually limited to signed-in users.',
        evidence: anonymous.map((g) => `${g.scheme} · ${label(g.permission)} → anyone`),
        objects: schemeObjects(anonymous, 'anonymous grant'),
        result: 'Granted to anyone on the web',
        recommendation: 'Replace "Anyone on the web" with a group or role unless the projects are meant to be public.',
        explanation: 'Some permission schemes grant permissions to anonymous users. This is often carried over unintentionally from Data Center.',
      });
      findings.push(f);
      rules.push(makeRule('Permissions', 'No anonymous grants', grants.length, anonymous.length, [f.id]));
    } else {
      rules.push(makeRule('Permissions', 'No anonymous grants', grants.length, 0));
    }

    // 3. Grants to single users who are deactivated or unknown.
    const userGrants = grants.filter((g) => g.holder.type === 'user');
    const accountIds = [...new Set(userGrants.map((g) => g.holder.parameter || g.holder.value).filter(Boolean))];
    const found = new Map();
    let lookupOk = true;
    for (let i = 0; i < accountIds.length; i += USER_BATCH) {
      if (Date.now() > deadline) { lookupOk = false; limitations.push('Not every user in permission schemes could be checked before the time limit.'); break; }
      const batch = accountIds.slice(i, i + USER_BATCH);
      const query = batch.map((id) => `accountId=${encodeURIComponent(id)}`).join('&');
      // eslint-disable-next-line no-await-in-loop
      const res = await safely(
        () => jira(assumeTrustedRoute(`/rest/api/3/user/bulk?maxResults=${USER_BATCH}&${query}`)),
        (e) => { lookupOk = false; unavailable.push(unavailableArea('User accounts', e)); },
      );
      if (!res) break;
      (res.values || []).forEach((u) => found.set(u.accountId, u));
    }
    const badUsers = lookupOk ? userGrants.filter((g) => {
      const u = found.get(g.holder.parameter || g.holder.value);
      return !u || u.active === false;
    }) : [];
    if (badUsers.length) {
      const f = makeFinding({
        prefix: 'PRM',
        key: 'permission:inactive-user',
        title: 'Permission schemes grant access to deactivated or unknown users',
        severity: 'Medium',
        category: CATEGORY,
        type: 'Unresolved user',
        scope: `${plural(badUsers.length, 'grant')} · ${plural(new Set(badUsers.map((g) => g.scheme)).size, 'scheme')}`,
        detections: badUsers.length,
        impact: 'These grants no longer give anyone access, so the permission may silently be missing for the person who replaced them.',
        evidence: badUsers.map((g) => {
          const id = g.holder.parameter || g.holder.value;
          const u = found.get(id);
          return `${g.scheme} · ${label(g.permission)} → ${u ? `${u.displayName} (deactivated)` : `unknown account ${id}`}`;
        }),
        objects: schemeObjects(badUsers, 'grant'),
        result: 'Granted user is deactivated or unknown',
        recommendation: 'Replace single-user grants with a group or project role.',
        explanation: `${plural(badUsers.length, 'permission grant')} point to accounts that are deactivated or no longer exist.`,
      });
      findings.push(f);
      rules.push(makeRule('Permissions', 'Granted users are active', userGrants.length, badUsers.length, [f.id]));
    } else {
      rules.push(makeRule('Permissions', 'Granted users are active', userGrants.length, 0, [], !lookupOk));
    }
  }

  let compared = 0;
  if (snapshot) {
    compared = await compareWithSnapshot({
      snapshot, cmp, findings, rules, limitations, unavailable, deadline, schemes, groupsComplete, groupNames, groupNameById,
    });
  }

  return {
    objects: (schemes ? schemes.length : 0) + groups.length + compared,
    findings,
    rules,
    unavailable,
    limitations,
    comparison: snapshot ? cmp.result(snapshot.id) : null,
  };
}

async function compareWithSnapshot({
  snapshot, cmp, findings, rules, limitations, unavailable, deadline, schemes, groupsComplete, groupNames, groupNameById,
}) {
  let compared = 0;
  const dcSchemes = snapshot.has('permissionSchemes') ? snapshot.data.permissionSchemes : [];

  // Only schemes used by a project that exists in Cloud are expected there.
  const cloudProjects = dcSchemes.length ? await safely(
    () => paginate((s, m) => route`/rest/api/3/project/search?startAt=${s}&maxResults=${m}`, { pageSize: 50, deadline }),
    (e) => unavailable.push(unavailableArea('Projects', e)),
  ) : null;
  const cloudKeys = cloudProjects && !cloudProjects.truncated ? new Set(cloudProjects.items.map((p) => String(p.key).toUpperCase())) : null;
  const hasUsage = dcSchemes.some((s) => s.projects.length);
  const inScope = !hasUsage ? dcSchemes
    : dcSchemes.filter((s) => s.projects.length && (!cloudKeys || s.projects.some((k) => cloudKeys.has(k))));

  // Groups that Data Center permission grants use, with where they are used. Grants of schemes
  // whose projects are not in Cloud do not count: nobody relies on them there.
  const grantUses = new Map();
  inScope.forEach((s) => s.grants.forEach((g) => {
    if (lower(g.holderType) !== 'group' || !g.holder) return;
    const k = lower(g.holder);
    if (!grantUses.has(k)) grantUses.set(k, []);
    grantUses.get(k).push({ scheme: s.name, permission: g.permission });
  }));

  // ---------- groups ----------
  const missingGroups = new Set();
  // Data Center group (lower case) -> Cloud group it maps to (lower case).
  const groupMap = new Map();
  const GROUP_RULE = 'Data Center groups exist in Cloud';
  if (snapshotLacks(snapshot, 'groups') || !groupsComplete) {
    rules.push(makeRule('Groups', GROUP_RULE, 0, 0, [], true));
    if (snapshot.has('groups')) {
      snapshot.data.groups.forEach((g) => cmp.add({ area: 'Groups', item: g.name, dc: g.memberCount !== undefined ? plural(g.memberCount, 'member') : 'Present', cloud: 'Not read', status: 'Unavailable' }));
    }
  } else {
    const dcGroups = snapshot.data.groups;
    compared += dcGroups.length;
    const usedId = findingId('PRM', 'permission:dc-missing-group-used');
    const otherId = findingId('PRM', 'permission:dc-missing-group');
    const used = [];
    const other = [];
    dcGroups.forEach((g) => {
      const k = lower(g.name);
      const members = g.memberCount !== undefined ? plural(g.memberCount, 'member') : 'Present';
      const hit = matchCloudGroup(g.name, groupNames);
      if (hit) {
        groupMap.set(k, hit.name);
        cmp.add({
          area: 'Groups', item: g.name, dc: members, cloud: 'Present', status: 'Matched',
          note: hit.alias ? `Cloud default group "${hit.name}"` : undefined,
        });
        return;
      }
      missingGroups.add(k);
      const uses = grantUses.get(k);
      (uses ? used : other).push(g);
      cmp.add({ area: 'Groups', item: g.name, dc: members, cloud: 'Not found', status: 'Missing', findingId: uses ? usedId : otherId, note: uses ? `Used in ${plural(uses.length, 'grant')}` : undefined });
    });
    if (used.length) {
      findings.push(makeFinding({
        prefix: 'PRM',
        key: 'permission:dc-missing-group-used',
        source: 'snapshot',
        title: 'Groups used in Data Center permission schemes are missing in Cloud',
        severity: 'High',
        category: CATEGORY,
        type: 'Group not migrated',
        scope: `${plural(used.length, 'group')} · ${plural(used.reduce((n, g) => n + grantUses.get(lower(g.name)).length, 0), 'grant')}`,
        detections: used.length,
        impact: 'Members of these groups had project permissions in Data Center that nobody receives in Cloud, so they may be unable to see or work on issues.',
        objects: uniqueObjects(used, (g) => ({
          kind: 'GR', name: g.name, missing: true,
          detail: [g.memberCount !== undefined ? plural(g.memberCount, 'member') : null, plural(grantUses.get(lower(g.name)).length, 'grant')].filter(Boolean).join(' · '),
        })),
        result: 'Group not found in Cloud',
        evidence: used.map((g) => {
          const uses = grantUses.get(lower(g.name));
          return `${g.name}${g.memberCount !== undefined ? ` (${plural(g.memberCount, 'member')})` : ''} · ${uses.slice(0, 3).map((u) => `${u.scheme}: ${label(u.permission)}`).join('; ')}${uses.length > 3 ? ` +${uses.length - 3} more` : ''}`;
        }),
        recommendation: 'Create or sync these groups in Cloud (for example through your identity provider) and add their members, then check the permission schemes that use them.',
        explanation: `${plural(used.length, 'group')} that Data Center permission schemes rely on ${used.length === 1 ? 'does' : 'do'} not exist in Jira Cloud.`,
      }));
    }
    if (other.length) {
      findings.push(makeFinding({
        prefix: 'PRM',
        key: 'permission:dc-missing-group',
        source: 'snapshot',
        title: 'Data Center groups are missing in Cloud',
        severity: 'Low',
        category: CATEGORY,
        type: 'Group not migrated',
        scope: plural(other.length, 'group'),
        detections: other.length,
        impact: 'Filters, dashboards, notification schemes and automation that were shared with these groups may no longer reach anyone.',
        evidence: other.map((g) => `${g.name}${g.memberCount !== undefined ? ` (${plural(g.memberCount, 'member')})` : ''}`),
        objects: uniqueObjects(other, (g) => ({ kind: 'GR', name: g.name, missing: true, detail: g.memberCount !== undefined ? plural(g.memberCount, 'member') : null })),
        result: 'Group not found in Cloud',
        recommendation: 'Confirm whether each group is still needed. Create the ones that are, or remove references to the others.',
        explanation: `${plural(other.length, 'group')} from the Data Center snapshot ${other.length === 1 ? 'does' : 'do'} not exist in Jira Cloud.`,
      }));
    }
    rules.push(makeRule('Groups', GROUP_RULE, dcGroups.length, used.length + other.length, [...(used.length ? [usedId] : []), ...(other.length ? [otherId] : [])]));
  }

  // ---------- permission schemes and grants ----------
  const SCHEME_RULES = ['Data Center permission schemes exist in Cloud', 'Data Center grants are present in Cloud'];
  if (snapshotLacks(snapshot, 'permissionSchemes') || !schemes) {
    SCHEME_RULES.forEach((r) => rules.push(makeRule('Permissions', r, 0, 0, [], true)));
    if (!schemes && snapshot.has('permissionSchemes')) {
      dcSchemes.forEach((s) => cmp.add({ area: 'Permission schemes', item: s.name, dc: plural(s.grants.length, 'grant'), cloud: 'Not read', status: 'Unavailable' }));
    }
    return compared;
  }

  const skipped = dcSchemes.length - inScope.length;
  if (skipped) limitations.push(`${plural(skipped, 'Data Center permission scheme')} ${skipped === 1 ? 'was' : 'were'} not compared, because no project that exists in Cloud uses ${skipped === 1 ? 'it' : 'them'}.`);
  compared += inScope.length;

  const cloudByName = new Map();
  schemes.forEach((s) => { const k = normalizeName(s.name); if (!cloudByName.has(k)) cloudByName.set(k, s); });
  const cloudKeysOf = (s) => {
    const keys = new Set();
    (s.permissions || []).forEach((p) => {
      const h = p.holder || {};
      const type = lower(h.type);
      let name = '';
      if (type === 'group') name = (h.group && h.group.name) || groupNameById.get(h.value) || h.parameter || '';
      if (type === 'projectrole') name = (h.projectRole && h.projectRole.name) || '';
      // When Jira does not return the role or group name, any holder of that type counts as a match.
      keys.add(`${p.permission}|${type}|${NAMED_HOLDERS.includes(type) ? (lower(name) || '*') : ''}`);
    });
    return keys;
  };

  const schemeId = findingId('PRM', 'permission:dc-missing-scheme');
  const grantId = findingId('PRM', 'permission:dc-missing-grant');
  const missingSchemes = [];
  const missingGrants = [];
  let userGrants = 0;
  let grantsCompared = 0;
  inScope.forEach((d) => {
    const c = cloudByName.get(normalizeName(d.name));
    if (!c) {
      missingSchemes.push(d);
      cmp.add({ area: 'Permission schemes', item: d.name, dc: plural(d.grants.length, 'grant'), cloud: 'Not found', status: 'Missing', findingId: schemeId, note: d.projects.length ? `Projects ${d.projects.slice(0, 4).join(', ')}${d.projects.length > 4 ? ' …' : ''}` : undefined });
      return;
    }
    const have = cloudKeysOf(c);
    const comparable = d.grants.filter((g) => lower(g.holderType) !== 'user');
    userGrants += d.grants.length - comparable.length;
    const lacking = comparable.filter((g) => {
      const type = lower(g.holderType);
      if (type === 'group' && missingGroups.has(lower(g.holder))) return false; // reported with the missing group
      const holder = type === 'group' ? (groupMap.get(lower(g.holder)) || (matchCloudGroup(g.holder, groupNames) || {}).name || g.holder) : g.holder;
      const key = dcGrantKey({ ...g, holder });
      return !have.has(key) && !(NAMED_HOLDERS.includes(type) && have.has(`${g.permission}|${type}|*`));
    });
    grantsCompared += comparable.length;
    lacking.forEach((g) => missingGrants.push({ scheme: d, g, c }));
    cmp.add({
      area: 'Permission schemes',
      item: d.name,
      dc: plural(comparable.length, 'grant'),
      cloud: plural((c.permissions || []).length, 'grant'),
      status: lacking.length ? 'Mismatched' : 'Matched',
      note: lacking.length ? `${plural(lacking.length, 'grant')} missing` : (c.name !== d.name ? `Cloud name "${c.name}"` : undefined),
      findingId: lacking.length ? grantId : undefined,
    });
  });
  if (userGrants) limitations.push(`${plural(userGrants, 'single-user grant')} in Data Center schemes ${userGrants === 1 ? 'was' : 'were'} not compared, because Data Center usernames cannot be matched to Cloud account IDs.`);

  if (missingSchemes.length) {
    findings.push(makeFinding({
      prefix: 'PRM',
      key: 'permission:dc-missing-scheme',
      source: 'snapshot',
      title: 'Permission schemes from Data Center are missing in Cloud',
      severity: 'Medium',
      category: CATEGORY,
      type: 'Scheme not migrated',
      projects: missingSchemes.flatMap((s) => s.projects),
      scope: plural(missingSchemes.length, 'scheme'),
      detections: missingSchemes.length,
      impact: 'Projects that used these schemes now follow a different scheme in Cloud, so people may have more or less access than before.',
      evidence: missingSchemes.map((s) => `${s.name} · ${plural(s.grants.length, 'grant')}${s.projects.length ? ` · ${s.projects.slice(0, 5).join(', ')}${s.projects.length > 5 ? ' …' : ''}` : ''}`),
      objects: uniqueObjects(missingSchemes, (s) => ({
        kind: 'PS', name: s.name, missing: true, path: adminPath.schemes(),
        detail: [plural(s.grants.length, 'grant'), s.projects.length ? `Used by ${s.projects.slice(0, 4).join(', ')}${s.projects.length > 4 ? ' …' : ''}` : null].filter(Boolean).join(' · '),
      })),
      result: 'No permission scheme with this name in Cloud',
      recommendation: 'Check which permission scheme each listed project uses in Cloud and compare its grants with the Data Center scheme.',
      explanation: `${plural(missingSchemes.length, 'permission scheme')} from Data Center ${missingSchemes.length === 1 ? 'has' : 'have'} no scheme with the same name in Jira Cloud.`,
    }));
  }
  if (missingGrants.length) {
    const core = missingGrants.filter(({ g }) => CORE_PERMISSIONS.has(g.permission));
    findings.push(makeFinding({
      prefix: 'PRM',
      key: 'permission:dc-missing-grant',
      source: 'snapshot',
      title: 'Permission grants from Data Center are missing in Cloud',
      severity: core.length ? 'High' : 'Medium',
      category: CATEGORY,
      type: 'Grant not migrated',
      projects: missingGrants.flatMap(({ scheme }) => scheme.projects),
      scope: `${plural(missingGrants.length, 'grant')} · ${plural(new Set(missingGrants.map((x) => x.scheme.name)).size, 'scheme')}`,
      detections: missingGrants.length,
      impact: core.length
        ? 'People lost everyday permissions such as browsing, creating or editing issues in the projects that use these schemes.'
        : 'People lost permissions they had in Data Center in the projects that use these schemes.',
      evidence: missingGrants.map(({ scheme, g }) => `${scheme.name} · ${describeDcGrant(g)}`),
      objects: uniqueObjects(missingGrants, ({ c }) => ({ kind: 'PS', name: c.name, path: adminPath.scheme(c.id), unit: 'missing grant' })),
      result: 'Grants missing from the Cloud scheme',
      recommendation: 'Add the missing grants to the Cloud permission schemes, or confirm each one was removed on purpose.',
      explanation: `${plural(missingGrants.length, 'grant')} in Data Center permission schemes ${missingGrants.length === 1 ? 'is' : 'are'} not in the Cloud scheme with the same name.`,
    }));
  }
  rules.push(makeRule('Permissions', SCHEME_RULES[0], inScope.length, missingSchemes.length, missingSchemes.length ? [schemeId] : []));
  rules.push(makeRule('Permissions', SCHEME_RULES[1], grantsCompared, missingGrants.length, missingGrants.length ? [grantId] : []));
  return compared;
}
