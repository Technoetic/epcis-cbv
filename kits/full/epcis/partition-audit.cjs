'use strict';

// Opt-in PostgreSQL 17 Partition-Tiling Cutover Proof (v0.21.0).
//
// Pattern adapted offline from AstroQ /catalog `flip_basis` & `/new` delta
// discipline and scalegenius/pg_bitemporal range partitioning hygiene:
//  1. Proves mathematically that declared partition bounds tile [domain.ge,
//     domain.lt) contiguously with zero gaps and zero overlaps.
//  2. Verifies defaultPartitionRows === 0 (no unrouted spillover rows).
//  3. Verifies per-partition sourceRows === targetRows and optional checksum
//     equality before cutover flip.
//  4. Emits an explicit `flipOk` boolean and `flipBasis` explanation plus
//     optional incremental delta (`rowsBefore`, `rowsAfter`, `rowsAdded`).
//
// Pure offline JSON manifest audit: zero SQL schema edits and zero live DB
// connections required.

const { check, object, instant } = require('./profile.cjs');
const { entry } = require('./signing.cjs');

const PARTITION_MANIFEST_SCHEMA = 'epcis/partition-inventory/1.0';
const PARTITION_AUDIT_SCHEMA = 'epcis/partition-cutover-audit/1.0';
const PG_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}(?:\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/;

const PARTITION_AUDIT_LIMITS = Object.freeze([
  'This audit verifies the supplied partition inventory manifest offline (range tiling, zero default-partition spillover, row-count and optional checksum parity); it does not query a live PostgreSQL server.',
  'Row-count parity does not verify row-level payload equality unless per-partition sourceChecksum and targetChecksum digests are also supplied and verified externally.',
  'flipOk: true confirms only the declared manifest invariants; operators must still enforce lock timeouts, replication lag checks and transactional cutover discipline in PostgreSQL.',
]);

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function parseBound(value, path, expectedKind) {
  if (typeof value === 'string') {
    check(!expectedKind || expectedKind === 'timestamp', path, 'bound type mixes timestamps and integers', 'InvalidInput');
    return { kind: 'timestamp', raw: value, num: instant(value, path) };
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    check(!expectedKind || expectedKind === 'integer', path, 'bound type mixes timestamps and integers', 'InvalidInput');
    return { kind: 'integer', raw: value, num: BigInt(value) };
  }
  check(false, path, 'expected an ISO timestamp string or safe integer bound', 'InvalidInput');
}

function nonNegInt(value, path) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    path, 'expected a non-negative safe integer', 'InvalidInput');
  return value;
}

/**
 * Audit a PostgreSQL 17 partition inventory manifest for cutover readiness.
 */
function partitionCutoverAudit(manifest) {
  object(manifest, 'manifest');
  check(manifest.schema === PARTITION_MANIFEST_SCHEMA, 'manifest.schema',
    'unsupported partition inventory schema (expected ' + PARTITION_MANIFEST_SCHEMA + ')', 'InvalidInput');
  check(typeof manifest.table === 'string' && PG_IDENT_RE.test(manifest.table), 'manifest.table',
    'expected a valid PostgreSQL table identifier (e.g. mes.trace_events)', 'InvalidInput');

  object(manifest.domain, 'manifest.domain');
  const domainGe = parseBound(manifest.domain.ge, 'manifest.domain.ge', null);
  const domainLt = parseBound(manifest.domain.lt, 'manifest.domain.lt', domainGe.kind);
  check(domainGe.num < domainLt.num, 'manifest.domain', 'domain.ge must be strictly less than domain.lt', 'InvalidInput');

  const defaultPartitionRows = nonNegInt(manifest.defaultPartitionRows, 'manifest.defaultPartitionRows');
  check(Array.isArray(manifest.partitions) && manifest.partitions.length >= 1 && manifest.partitions.length <= 512,
    'manifest.partitions', 'supply 1..512 partitions', 'InvalidInput');

  const alerts = [];
  const notices = [];
  const seenNames = new Set();
  const parsed = [];
  let rangeBoundsValid = true;
  let duplicateNames = false;

  for (let i = 0; i < manifest.partitions.length; i++) {
    const p = manifest.partitions[i];
    const loc = `manifest.partitions[${i}]`;
    object(p, loc);
    check(typeof p.name === 'string' && PG_IDENT_RE.test(p.name), loc + '.name',
      'expected a valid partition identifier', 'InvalidInput');
    if (seenNames.has(p.name)) {
      duplicateNames = true;
      alerts.push(entry('DUPLICATE_PARTITION_NAME', `duplicate partition name "${p.name}"`, { partition: p.name }));
    }
    seenNames.add(p.name);

    object(p.range, loc + '.range');
    const ge = parseBound(p.range.ge, loc + '.range.ge', domainGe.kind);
    const lt = parseBound(p.range.lt, loc + '.range.lt', domainGe.kind);
    if (ge.num >= lt.num) {
      rangeBoundsValid = false;
      alerts.push(entry('INVALID_PARTITION_RANGE', `partition "${p.name}" has ge >= lt`,
        { partition: p.name, ge: ge.raw, lt: lt.raw }));
    }
    const sourceRows = nonNegInt(p.sourceRows, loc + '.sourceRows');
    const targetRows = nonNegInt(p.targetRows, loc + '.targetRows');
    let sourceChecksum = null;
    if (p.sourceChecksum !== undefined && p.sourceChecksum !== null) {
      check(typeof p.sourceChecksum === 'string' && p.sourceChecksum.trim().length > 0,
        loc + '.sourceChecksum', 'expected a non-empty checksum string', 'InvalidInput');
      sourceChecksum = p.sourceChecksum;
    }
    let targetChecksum = null;
    if (p.targetChecksum !== undefined && p.targetChecksum !== null) {
      check(typeof p.targetChecksum === 'string' && p.targetChecksum.trim().length > 0,
        loc + '.targetChecksum', 'expected a non-empty checksum string', 'InvalidInput');
      targetChecksum = p.targetChecksum;
    }
    parsed.push({
      name: p.name,
      ge,
      lt,
      sourceRows,
      targetRows,
      sourceChecksum,
      targetChecksum,
    });
  }

  // Sort deterministically by (range.ge, range.lt, name).
  parsed.sort((a, b) => (a.ge.num < b.ge.num ? -1 : a.ge.num > b.ge.num ? 1
    : a.lt.num < b.lt.num ? -1 : a.lt.num > b.lt.num ? 1 : compareText(a.name, b.name)));

  const gaps = [];
  const overlaps = [];
  const boundaryIssues = [];

  if (parsed[0].ge.num > domainGe.num) {
    gaps.push({ after: 'domain.ge', before: parsed[0].name, ge: domainGe.raw, lt: parsed[0].ge.raw });
    boundaryIssues.push('DOMAIN_START_GAP');
  } else if (parsed[0].ge.num < domainGe.num) {
    boundaryIssues.push('DOMAIN_START_OVERFLOW');
  }

  // Sweep with running maximum right endpoint so nested/wide partitions never
  // create false gaps or hide later overlaps / end-boundary overflows.
  let maxRight = parsed[0];
  for (let i = 1; i < parsed.length; i++) {
    const curr = parsed[i];
    if (curr.ge.num > maxRight.lt.num) {
      gaps.push({ after: maxRight.name, before: curr.name, ge: maxRight.lt.raw, lt: curr.ge.raw });
    } else if (curr.ge.num < maxRight.lt.num) {
      overlaps.push({
        left: maxRight.name,
        right: curr.name,
        ge: curr.ge.raw,
        lt: curr.lt.num < maxRight.lt.num ? curr.lt.raw : maxRight.lt.raw,
      });
    }
    if (curr.lt.num > maxRight.lt.num) maxRight = curr;
  }

  if (maxRight.lt.num < domainLt.num) {
    gaps.push({ after: maxRight.name, before: 'domain.lt', ge: maxRight.lt.raw, lt: domainLt.raw });
    boundaryIssues.push('DOMAIN_END_GAP');
  } else if (maxRight.lt.num > domainLt.num) {
    boundaryIssues.push('DOMAIN_END_OVERFLOW');
  }

  const chunkRangesTileDomain = rangeBoundsValid && !duplicateNames &&
    gaps.length === 0 && overlaps.length === 0 && boundaryIssues.length === 0;

  if (gaps.length > 0) {
    alerts.push(entry('PARTITION_GAP', `${gaps.length} uncovered range gap(s) detected in partition tiling`,
      { count: gaps.length, examples: gaps.slice(0, 5) }));
  }
  if (overlaps.length > 0) {
    alerts.push(entry('PARTITION_OVERLAP', `${overlaps.length} overlapping partition range pair(s) detected`,
      { count: overlaps.length, examples: overlaps.slice(0, 5) }));
  }
  for (const code of boundaryIssues) {
    if (code.endsWith('OVERFLOW')) {
      alerts.push(entry(code, 'partition range extends outside declared domain bounds'));
    }
  }

  const defaultPartitionEmpty = defaultPartitionRows === 0;
  if (!defaultPartitionEmpty) {
    alerts.push(entry('NON_EMPTY_DEFAULT_PARTITION',
      `DEFAULT partition holds ${defaultPartitionRows} unrouted row(s); drain before cutover`,
      { defaultPartitionRows }));
  }

  let totalSourceRowsBig = 0n;
  let totalTargetRowsBig = 0n;
  const rowMismatches = [];
  const checksumMismatches = [];
  let checksumCheckedCount = 0;

  for (const p of parsed) {
    totalSourceRowsBig += BigInt(p.sourceRows);
    totalTargetRowsBig += BigInt(p.targetRows);
    if (p.sourceRows !== p.targetRows) {
      rowMismatches.push({
        partition: p.name,
        sourceRows: p.sourceRows,
        targetRows: p.targetRows,
        delta: p.targetRows - p.sourceRows,
      });
    }
    if (p.sourceChecksum !== null || p.targetChecksum !== null) {
      checksumCheckedCount++;
      if (p.sourceChecksum !== p.targetChecksum) {
        checksumMismatches.push({
          partition: p.name,
          sourceChecksum: p.sourceChecksum,
          targetChecksum: p.targetChecksum,
        });
      }
    }
  }

  const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
  check(totalSourceRowsBig <= MAX_SAFE && totalTargetRowsBig <= MAX_SAFE, 'manifest.partitions',
    'total row count exceeds safe integer precision', 'TooLarge');
  const totalSourceRows = Number(totalSourceRowsBig);
  const totalTargetRows = Number(totalTargetRowsBig);

  const rowCountParity = rowMismatches.length === 0 && totalSourceRows === totalTargetRows;
  const checksumParity = checksumMismatches.length === 0;

  if (!rowCountParity) {
    alerts.push(entry('PARTITION_ROW_MISMATCH',
      `${rowMismatches.length} partition(s) disagree between sourceRows and targetRows`,
      { count: rowMismatches.length, examples: rowMismatches.slice(0, 5) }));
  }
  if (!checksumParity) {
    alerts.push(entry('PARTITION_CHECKSUM_MISMATCH',
      `${checksumMismatches.length} partition(s) disagree between sourceChecksum and targetChecksum`,
      { count: checksumMismatches.length, examples: checksumMismatches.slice(0, 5) }));
  }
  if (checksumCheckedCount === 0) {
    notices.push(entry('CHECKSUMS_NOT_SUPPLIED',
      'no per-partition checksums supplied; parity verified on row counts only'));
  }

  let incrementalDelta = null;
  if (manifest.priorSnapshot !== undefined) {
    object(manifest.priorSnapshot, 'manifest.priorSnapshot');
    if (manifest.priorSnapshot.asOf !== undefined && manifest.priorSnapshot.asOf !== null) {
      instant(manifest.priorSnapshot.asOf, 'manifest.priorSnapshot.asOf');
    }
    const rowsBefore = nonNegInt(manifest.priorSnapshot.totalRows, 'manifest.priorSnapshot.totalRows');
    const rowsAdded = totalTargetRows - rowsBefore;
    incrementalDelta = {
      asOf: manifest.priorSnapshot.asOf ?? null,
      rowsBefore,
      rowsAfter: totalTargetRows,
      rowsAdded,
    };
    if (rowsAdded < 0) {
      alerts.push(entry('NEGATIVE_ROW_DELTA',
        `target row total (${totalTargetRows}) is smaller than prior snapshot (${rowsBefore})`,
        incrementalDelta));
    }
  }

  const nonNegativeDelta = incrementalDelta === null || incrementalDelta.rowsAdded >= 0;
  const predicates = {
    rangeBoundsValid,
    noDuplicateNames: !duplicateNames,
    chunkRangesTileDomain,
    defaultPartitionEmpty,
    rowCountParity,
    checksumParity,
    ...(incrementalDelta !== null ? { nonNegativeDelta } : {}),
  };
  const failedPredicates = Object.entries(predicates).filter(([, ok]) => !ok).map(([k]) => k);
  const flipOk = failedPredicates.length === 0;
  const flipBasis = flipOk ? 'all_checks_passed' : failedPredicates.join('+');

  return {
    schema: PARTITION_AUDIT_SCHEMA,
    table: manifest.table,
    domain: { ge: domainGe.raw, lt: domainLt.raw, kind: domainGe.kind },
    flipOk,
    flipBasis,
    predicates,
    totals: {
      partitions: parsed.length,
      sourceRows: totalSourceRows,
      targetRows: totalTargetRows,
      defaultPartitionRows,
      checksumCheckedPartitions: checksumCheckedCount,
    },
    gaps,
    overlaps,
    rowMismatches,
    checksumMismatches,
    ...(incrementalDelta !== null ? { incrementalDelta } : {}),
    reviewRequired: alerts.length > 0,
    alerts,
    notices,
    limits: [...PARTITION_AUDIT_LIMITS],
  };
}

module.exports = {
  partitionCutoverAudit,
  PARTITION_MANIFEST_SCHEMA,
  PARTITION_AUDIT_SCHEMA,
  PARTITION_AUDIT_LIMITS,
};
