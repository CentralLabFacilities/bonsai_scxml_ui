/**
 * The loaded runtime belongs to one semantic workflow document. Editor-only
 * position changes cannot change SCXML state identity, so they must not
 * invalidate its highlight and camera projection.
 *
 * Fingerprints come from getWorkflowDocumentFingerprint(), whose normalized
 * node records contain x/y, expanded-frame sizes and editorPositions, and
 * slot definitions contain clone/layout positions. These are presentation
 * metadata, not execution semantics. Every other field (including node IDs,
 * parent IDs, parameters, transitions, slot XPaths and inheritance) remains
 * part of the comparison. Do not relax the document-generation and
 * file-identity checks in useLiveExecution.
 */
export function sameRuntimeDocumentIgnoringPositions(loadedFingerprint, currentFingerprint) {
  if (typeof loadedFingerprint !== "string" || typeof currentFingerprint !== "string") return false;
  if (loadedFingerprint === currentFingerprint) return true;

  try {
    const loaded = JSON.parse(loadedFingerprint);
    const current = JSON.parse(currentFingerprint);
    if (!Array.isArray(loaded?.nodes) || !Array.isArray(current?.nodes)) return false;

    const withoutPositions = (document) => ({
      ...document,
      nodes: document.nodes.map((node) => {
        if (!node || typeof node !== "object" || Array.isArray(node)) return node;
        const {
          x: _x, y: _y, editorWidth: _width, editorHeight: _height,
          editorPositions: _positions, ...rest
        } = node;
        return rest;
      }),
      slotDefinitions: Array.isArray(document.slotDefinitions)
        ? document.slotDefinitions.map((slot) => {
            if (!slot || typeof slot !== "object" || Array.isArray(slot)) return slot;
            const { positions: _positions, ...semanticDefinition } = slot;
            return semanticDefinition;
          })
        : document.slotDefinitions,
    });
    return JSON.stringify(withoutPositions(loaded)) === JSON.stringify(withoutPositions(current));
  } catch {
    // An unexpected fingerprint format must never crash React rendering
    // or accidentally enable following a different runtime document.
    return false;
  }
}
