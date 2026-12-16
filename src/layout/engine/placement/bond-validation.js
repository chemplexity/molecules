/** @module placement/bond-validation */

import { AUDIT_PLANAR_VALIDATION, BRIDGED_VALIDATION, FUSED_RESCUE_LIMITS, IMPROVEMENT_EPSILON } from '../constants.js';
import { getTemplateById } from '../templates/library.js';
import { buildScaffoldPlan } from '../model/scaffold-plan.js';
import { isMetalAtom } from '../topology/metal-centers.js';

const PRESERVED_PROJECTED_WHOLE_COMPONENT_MAX_HEAVY_ATOMS = 40;

/**
 * Returns whether a bond lies fully inside the requested atom set.
 * @param {object} bond - Bond descriptor.
 * @param {Set<string>} atomIdSet - Candidate atom IDs.
 * @returns {boolean} True when both bond endpoints are inside the set.
 */
function isInternalBond(bond, atomIdSet) {
  return atomIdSet.has(bond.a) && atomIdSet.has(bond.b);
}

/**
 * Resolves the validation class implied by a matched template.
 * @param {string|null} templateId - Matched template ID.
 * @returns {'planar'|'bridged'|'haptic'} Validation class for the template.
 */
function templateValidationClass(templateId) {
  const template = templateId ? getTemplateById(templateId) : null;
  if (!template?.geometryValidation) {
    return 'planar';
  }
  return template.geometryValidation.maxBondLengthFactor === BRIDGED_VALIDATION.maxBondLengthFactor && template.geometryValidation.minBondLengthFactor === BRIDGED_VALIDATION.minBondLengthFactor
    ? 'bridged'
    : 'planar';
}

/**
 * Resolves the validation class implied by a placement result.
 * @param {string} family - Resolved placement family.
 * @param {string|null|undefined} placementMode - Placement mode returned by the family layouter.
 * @param {string|null} [templateId] - Matched template ID when available.
 * @returns {'planar'|'bridged'|'haptic'} Validation class for the placed bonds.
 */
export function resolvePlacementValidationClass(family, placementMode, templateId = null) {
  if (placementMode === 'projected-kamada-kawai' || placementMode === 'kamada-kawai-cage' || placementMode === 'pericondensed') {
    return 'bridged';
  }
  if (placementMode === 'constructed-bridged' || placementMode === 'constructed-aromatic-capped-fused-square-bridge') {
    return 'bridged';
  }
  if (placementMode === 'template') {
    if (family === 'bridged' && !templateId) {
      return 'bridged';
    }
    return templateValidationClass(templateId);
  }
  return 'planar';
}

/**
 * Assigns one validation class to every bond internal to the requested atom set.
 * @param {object} layoutGraph - Layout graph shell.
 * @param {Iterable<string>} atomIds - Atom IDs whose internal bonds should be tagged.
 * @param {'planar'|'bridged'|'haptic'} validationClass - Validation class to assign.
 * @param {Map<string, 'planar'|'bridged'|'haptic'>} [targetMap] - Optional output map to update.
 * @param {{overwrite?: boolean}} [options] - Assignment options.
 * @returns {Map<string, 'planar'|'bridged'|'haptic'>} Updated validation-class map.
 */
export function assignBondValidationClass(layoutGraph, atomIds, validationClass, targetMap = new Map(), options = {}) {
  const atomIdSet = new Set(atomIds);
  const overwrite = options.overwrite ?? true;
  for (const bond of layoutGraph.bonds.values()) {
    if (!isInternalBond(bond, atomIdSet)) {
      continue;
    }
    if (!overwrite && targetMap.has(bond.id)) {
      continue;
    }
    targetMap.set(bond.id, validationClass);
  }
  return targetMap;
}

/**
 * Returns whether a fused scaffold can use the same bounded bridged fallback
 * considered by fresh mixed-family placement.
 * @param {object} candidate - Fused ring-system scaffold candidate.
 * @returns {boolean} True when the fused topology is eligible.
 */
function supportsProjectedFusedFallback(candidate) {
  if (candidate.family !== 'fused' || candidate.templateId) {
    return false;
  }
  const atomCount = candidate.atomCount ?? candidate.atomIds.length;
  const ringCount = candidate.ringCount ?? candidate.ringIds.length;
  return (
    (atomCount <= FUSED_RESCUE_LIMITS.compactTricyclicMaxAtomCount && ringCount >= 3) ||
    (atomCount <= FUSED_RESCUE_LIMITS.compactTetracyclicMaxAtomCount && ringCount >= 4) ||
    (atomCount <= FUSED_RESCUE_LIMITS.compactCageMaxAtomCount && ringCount >= FUSED_RESCUE_LIMITS.compactCageMinRingCount) ||
    ringCount >= FUSED_RESCUE_LIMITS.largeCageMinRingCount ||
    ringCount >= Math.ceil(atomCount / 2)
  );
}

/**
 * Detects preserved projected geometry from bounded placement fallbacks. This
 * covers hybrid macrocycles whose dedicated placer cannot cover the whole ring
 * system, compact fused cages placed by a bridged/KK fallback, and nonaromatic
 * pericondensed fused systems that use projected validation directly.
 * Spiro-only macrocycles also use the incomplete-seed fallback, but require
 * all nonplanar bond lengths to be local to spiro junctions so a uniformly
 * distorted or otherwise stretched macrocycle is not reclassified.
 * Bridged-only macrocycles require nonplanar lengths at the junctions and a
 * bond-length spread that cannot come from uniformly scaling planar geometry.
 * A single bridged connection must keep all its deviations at that junction;
 * multiple bridges can distribute distortion over the small ring perimeters.
 * Multiple planar failures are required so an isolated
 * malformed bond cannot relax an otherwise planar scaffold. Fused candidates
 * must also contain both compression and extension, distinguishing a projected
 * cage pose from uniform scaling of an ordinary fused layout. Multi-ring metal
 * macrocycles may also retain projected covalent geometry even when their
 * coordination-ring basis has only one connection kind; donor links themselves
 * are excluded from the covalent geometry evidence.
 * @param {object} layoutGraph - Layout graph shell.
 * @param {object} candidate - Ring-system scaffold candidate.
 * @param {Map<string, {x: number, y: number}>|null} coords - Preserved coordinates.
 * @returns {boolean} True when bridged validation reconstructs the fallback mode.
 */
function hasProjectedFallbackGeometry(layoutGraph, candidate, coords) {
  if (!coords || candidate.templateId) {
    return false;
  }
  const ringIds = new Set(candidate.ringIds);
  const connections = layoutGraph.ringConnections.filter(connection => ringIds.has(connection.firstRingId) && ringIds.has(connection.secondRingId));
  const connectionKinds = new Set(connections.map(connection => connection.kind));
  const projectedMetalMacrocycle = candidate.family === 'macrocycle' && candidate.ringIds.length >= 3 && candidate.atomIds.some(id => isMetalAtom(layoutGraph.sourceMolecule.atoms.get(id)));
  const projectedHybridMacrocycle = candidate.family === 'macrocycle' && (connectionKinds.size >= 2 || projectedMetalMacrocycle);
  const projectedSpiroMacrocycle = candidate.family === 'macrocycle' && !projectedHybridMacrocycle && connectionKinds.size === 1 && connectionKinds.has('spiro');
  const projectedBridgedMacrocycle = candidate.family === 'macrocycle' && !projectedHybridMacrocycle && connectionKinds.size === 1 && connectionKinds.has('bridged');
  // An unmatched fused ring system is connected and has only fused edges.
  // At least one edge per ring therefore means its adjacency contains a cycle,
  // which is precisely what routes fresh placement through the pericondensed path.
  const projectedPericondensed = candidate.family === 'fused' && candidate.aromaticRingCount === 0 && connections.length >= ringIds.size;
  const projectedFusedFallback = supportsProjectedFusedFallback(candidate) || projectedPericondensed;
  if (!projectedHybridMacrocycle && !projectedSpiroMacrocycle && !projectedBridgedMacrocycle && !projectedFusedFallback) {
    return false;
  }

  const junctionIds = projectedSpiroMacrocycle || projectedBridgedMacrocycle ? new Set(connections.flatMap(connection => connection.sharedAtomIds)) : null;
  const requiresLocalDistortion = projectedSpiroMacrocycle || (projectedBridgedMacrocycle && connections.length === 1);
  const atomIds = new Set(candidate.atomIds);
  const bondLength = layoutGraph.options.bondLength;
  let planarFailureCount = 0;
  let compressedPlanarFailureCount = 0;
  let stretchedPlanarFailureCount = 0;
  let junctionFailureCount = 0;
  let minRatio = Infinity;
  let maxRatio = 0;
  let totalDeviation = 0;
  let sampleCount = 0;
  for (const bond of layoutGraph.bonds.values()) {
    if (!isInternalBond(bond, atomIds)) {
      continue;
    }
    // Coordination links do not participate in the covalent bond-length audit.
    // Their projected donor radii must not veto reconstruction of the organic
    // macrocycle's validation class.
    if (projectedMetalMacrocycle && (bond.kind !== 'covalent' || [bond.a, bond.b].some(id => layoutGraph.atoms.get(id)?.element === 'H'))) {
      continue;
    }
    const first = coords.get(bond.a);
    const second = coords.get(bond.b);
    if (!first || !second) {
      return false;
    }
    const ratio = Math.hypot(second.x - first.x, second.y - first.y) / bondLength;
    if (!Number.isFinite(ratio) || ratio < BRIDGED_VALIDATION.minBondLengthFactor || ratio > BRIDGED_VALIDATION.maxBondLengthFactor) {
      return false;
    }
    if (ratio < AUDIT_PLANAR_VALIDATION.minBondLengthFactor || ratio > AUDIT_PLANAR_VALIDATION.maxBondLengthFactor) {
      const touchesJunction = junctionIds?.has(bond.a) || junctionIds?.has(bond.b);
      if (requiresLocalDistortion && !touchesJunction) {
        return false;
      }
      junctionFailureCount += touchesJunction ? 1 : 0;
      planarFailureCount++;
      if (ratio < AUDIT_PLANAR_VALIDATION.minBondLengthFactor) {
        compressedPlanarFailureCount++;
      } else {
        stretchedPlanarFailureCount++;
      }
    }
    minRatio = Math.min(minRatio, ratio);
    maxRatio = Math.max(maxRatio, ratio);
    totalDeviation += Math.abs(ratio - 1);
    sampleCount++;
  }
  return (
    planarFailureCount >= 2 &&
    sampleCount > 0 &&
    totalDeviation / sampleCount <= BRIDGED_VALIDATION.maxMeanDeviation &&
    (!(projectedFusedFallback || projectedMetalMacrocycle) || (compressedPlanarFailureCount > 0 && stretchedPlanarFailureCount > 0)) &&
    (!projectedBridgedMacrocycle ||
      (junctionFailureCount >= 2 && maxRatio / minRatio > AUDIT_PLANAR_VALIDATION.maxBondLengthFactor / AUDIT_PLANAR_VALIDATION.minBondLengthFactor + IMPROVEMENT_EPSILON))
  );
}

/**
 * Detects coordinates produced by the bounded whole-component projected
 * Kamada–Kawai fallback used for compact mixed scaffolds containing a bridged
 * ring system. Reconstruction requires projected-but-valid heavy bonds,
 * compression and extension, and multiple planar failures outside a single
 * ring system so ordinary planar branches are not relaxed accidentally.
 * Only heavy bonds provide evidence, keeping the result independent of
 * hydrogen visibility.
 * @param {object} layoutGraph - Layout graph shell.
 * @param {{atomIds: string[], heavyAtomCount?: number}} component - Preserved connected component.
 * @param {Map<string, {x: number, y: number}>|null} coords - Preserved coordinates.
 * @returns {boolean} True when the whole heavy component needs projected validation.
 */
function hasProjectedWholeComponentGeometry(layoutGraph, component, coords) {
  if (
    !coords ||
    layoutGraph.components.length !== 1 ||
    (layoutGraph.traits?.containsMetal ?? false) === true ||
    (layoutGraph.traits?.bridgedRingConnectionCount ?? 0) <= 0 ||
    (component.heavyAtomCount ?? 0) <= 0 ||
    (component.heavyAtomCount ?? 0) > PRESERVED_PROJECTED_WHOLE_COMPONENT_MAX_HEAVY_ATOMS
  ) {
    return false;
  }

  const componentAtomIds = new Set(component.atomIds);
  const bondLength = layoutGraph.options.bondLength;
  let compressedPlanarFailureCount = 0;
  let stretchedPlanarFailureCount = 0;
  let externalPlanarFailureCount = 0;
  let totalDeviation = 0;
  let sampleCount = 0;
  for (const bond of layoutGraph.bonds.values()) {
    if (!isInternalBond(bond, componentAtomIds) || bond.kind !== 'covalent') {
      continue;
    }
    const firstAtom = layoutGraph.atoms.get(bond.a);
    const secondAtom = layoutGraph.atoms.get(bond.b);
    if (!firstAtom || !secondAtom || firstAtom.element === 'H' || secondAtom.element === 'H') {
      continue;
    }
    const first = coords.get(bond.a);
    const second = coords.get(bond.b);
    if (!first || !second) {
      return false;
    }
    const ratio = Math.hypot(second.x - first.x, second.y - first.y) / bondLength;
    if (!Number.isFinite(ratio) || ratio < BRIDGED_VALIDATION.minBondLengthFactor || ratio > BRIDGED_VALIDATION.maxBondLengthFactor) {
      return false;
    }
    if (ratio < AUDIT_PLANAR_VALIDATION.minBondLengthFactor || ratio > AUDIT_PLANAR_VALIDATION.maxBondLengthFactor) {
      if (ratio < AUDIT_PLANAR_VALIDATION.minBondLengthFactor) {
        compressedPlanarFailureCount++;
      } else {
        stretchedPlanarFailureCount++;
      }
      const firstRingSystemId = layoutGraph.atomToRingSystemId.get(bond.a);
      const secondRingSystemId = layoutGraph.atomToRingSystemId.get(bond.b);
      if (firstRingSystemId == null || secondRingSystemId == null || firstRingSystemId !== secondRingSystemId) {
        externalPlanarFailureCount++;
      }
    }
    totalDeviation += Math.abs(ratio - 1);
    sampleCount++;
  }

  return (
    compressedPlanarFailureCount > 0 && stretchedPlanarFailureCount > 0 && externalPlanarFailureCount >= 2 && sampleCount > 0 && totalDeviation / sampleCount <= BRIDGED_VALIDATION.maxMeanDeviation
  );
}

/**
 * Reconstructs validation classes for a component whose coordinates are retained.
 * Matched templates keep their declared geometry; unmatched bridged scaffolds
 * use projected validation. Only bonds internal to those ring systems receive
 * that class, leaving branches and ordinary planar scaffolds strictly planar.
 * Reuses the topology/template scaffold plan without generating coordinates.
 * @param {object} layoutGraph - Layout graph shell.
 * @param {{atomIds: string[]}} component - Preserved connected component.
 * @param {Map<string, 'planar'|'bridged'|'haptic'>} [targetMap] - Output map.
 * @param {Map<string, {x: number, y: number}>|null} [coords] - Preserved coordinates used to reconstruct projected ring or component geometry.
 * @returns {Map<string, 'planar'|'bridged'|'haptic'>} Updated validation classes.
 */
export function assignPreservedBondValidationClasses(layoutGraph, component, targetMap = new Map(), coords = null) {
  assignBondValidationClass(layoutGraph, component.atomIds, 'planar', targetMap, { overwrite: false });
  for (const candidate of buildScaffoldPlan(layoutGraph, component).candidates) {
    if (candidate.type !== 'ring-system') {
      continue;
    }
    const validationClass = candidate.templateId
      ? resolvePlacementValidationClass(candidate.family, 'template', candidate.templateId)
      : candidate.family === 'bridged' || hasProjectedFallbackGeometry(layoutGraph, candidate, coords)
        ? 'bridged'
        : 'planar';
    if (validationClass !== 'planar') {
      assignBondValidationClass(layoutGraph, candidate.atomIds, validationClass, targetMap);
    }
  }
  if (hasProjectedWholeComponentGeometry(layoutGraph, component, coords)) {
    const heavyAtomIds = component.atomIds.filter(atomId => layoutGraph.atoms.get(atomId)?.element !== 'H');
    assignBondValidationClass(layoutGraph, heavyAtomIds, 'bridged', targetMap, { overwrite: true });
  }
  return targetMap;
}

/**
 * Merges one bond-validation map into another.
 * @param {Map<string, 'planar'|'bridged'|'haptic'>} targetMap - Destination validation-class map.
 * @param {Map<string, 'planar'|'bridged'|'haptic'>|null|undefined} sourceMap - Source validation-class map.
 * @param {{overwrite?: boolean}} [options] - Merge options.
 * @returns {Map<string, 'planar'|'bridged'|'haptic'>} Updated destination map.
 */
export function mergeBondValidationClasses(targetMap, sourceMap, options = {}) {
  if (!sourceMap) {
    return targetMap;
  }
  const overwrite = options.overwrite ?? true;
  for (const [bondId, validationClass] of sourceMap) {
    if (!overwrite && targetMap.has(bondId)) {
      continue;
    }
    targetMap.set(bondId, validationClass);
  }
  return targetMap;
}
