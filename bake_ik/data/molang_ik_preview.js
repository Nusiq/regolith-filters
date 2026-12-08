(function () {
    const PLUGIN_ID = "molang_ik_preview";
    const IK_READ_PATTERN = /(?:^|\.)ik_read(?:\.|$)/i;
    const IK_SOLVE_PATTERN = /(?:^|\.)ik_solve(?:\.|$)/i;

    let originalStackAnimations = null;
    let autoApplyToggle = null;

    function isIkReadAnimation(anim) {
        return Boolean(
            anim &&
            typeof anim.name === "string" &&
            IK_READ_PATTERN.test(anim.name),
        );
    }

    function isIkSolveAnimation(anim) {
        return Boolean(
            anim &&
            typeof anim.name === "string" &&
            IK_SOLVE_PATTERN.test(anim.name),
        );
    }

    function findMatchingIkRead(solveAnim) {
        if (!solveAnim || typeof solveAnim.name !== "string") return null;
        const targetName = solveAnim.name
            .replace(/((?:^|\.))ik_solve((?:\.|$))/i, "$1ik_read$2")
            .toLowerCase();
        return (
            Animation.all.find(
                (a) =>
                    typeof a.name === "string" &&
                    a.name.toLowerCase() === targetName,
            ) || null
        );
    }

    function isAnimationExpired(anim) {
        return Boolean(
            anim.loop == "once" && Timeline.time > anim.length && anim.length,
        );
    }

    function getAnimationMultiplier(anim, controllerBlendValues) {
        let multiplier = anim.blend_weight
            ? Math.clamp(
                  Animator.MolangParser.parse(anim.blend_weight),
                  0,
                  Infinity,
              )
            : 1;
        if (
            controllerBlendValues &&
            typeof controllerBlendValues[anim.uuid] === "number"
        ) {
            multiplier *= controllerBlendValues[anim.uuid];
        }
        return multiplier;
    }

    /**
     * Evaluate an `ik_read` animation pass without mutating bone transforms or `pre_rotation`.
     * Converts Blockbench bind+animated mesh transforms into Bedrock Molang `this` values
     * (undoing X position, X/Y rotation inversions, and Three.js +24 Y root origin offset).
     */
    function evaluateIkReadAnimation(readAnim, controllerBlendValues) {
        if (isAnimationExpired(readAnim)) return;
        const multiplier = getAnimationMultiplier(
            readAnim,
            controllerBlendValues,
        );
        if (multiplier <= 0) return;

        Animator.MolangParser.context.animation = readAnim;

        for (const ba of Object.values(readAnim.animators)) {
            if (!(ba instanceof BoneAnimator)) continue;
            const group = ba.getGroup();
            const mesh = group?.mesh;
            if (!mesh) continue;

            const isRoot = !(group.parent instanceof Group);
            Animator.resetLastValues();
            Animator._last_values.position = [
                -mesh.position.x,
                isRoot ? mesh.position.y - 24 : mesh.position.y,
                mesh.position.z,
            ];
            Animator._last_values.rotation = [
                -Math.radToDeg(mesh.rotation.x),
                -Math.radToDeg(mesh.rotation.y),
                Math.radToDeg(mesh.rotation.z),
            ];
            Animator._last_values.scale = [
                mesh.scale.x,
                mesh.scale.y,
                mesh.scale.z,
            ];

            for (const channel of ["position", "rotation", "scale"]) {
                if (
                    !ba.muted?.[channel] &&
                    Array.isArray(ba[channel]) &&
                    ba[channel].length > 0
                ) {
                    ba.interpolate(channel);
                }
            }
        }
    }

    function animatorComputesSolver(ba) {
        return ["rotation", "position", "scale"].some(
            (channel) =>
                Array.isArray(ba[channel]) &&
                ba[channel].some((kf) =>
                    kf.data_points?.some((dp) =>
                        ["x", "y", "z"].some(
                            (axis) =>
                                typeof dp[axis] === "string" &&
                                dp[axis].includes(";"),
                        ),
                    ),
                ),
        );
    }

    /**
     * Evaluate an `ik_solve` pass across only the chain bones it animates.
     * Preserves `mesh.pre_rotation` on non-IK bones so Move/Rotate gizmos work while editing targets/ancestors.
     */
    function evaluateIkSolveAnimation(solveAnim, controllerBlendValues) {
        if (isAnimationExpired(solveAnim)) return;
        const multiplier = getAnimationMultiplier(
            solveAnim,
            controllerBlendValues,
        );
        if (multiplier <= 0) return;

        const isSelected = solveAnim === Animation.selected;
        const boneAnimators = Object.values(solveAnim.animators).filter(
            (ba) => ba instanceof BoneAnimator,
        );
        // Ensure solver-root expressions run before downstream joint bones that read computed v.ik_* variables.
        boneAnimators.sort(
            (a, b) =>
                Number(animatorComputesSolver(b)) -
                Number(animatorComputesSolver(a)),
        );

        for (const ba of boneAnimators) {
            const group = ba.getGroup();
            const mesh = group?.mesh;
            if (!mesh) continue;

            if (isSelected) {
                if (!mesh.pre_rotation) mesh.pre_rotation = new THREE.Euler();
                mesh.pre_rotation.copy(mesh.rotation);
            }

            Animator.resetLastValues();
            ba.displayFrame(multiplier);
        }
    }

    function runAnimationEffects(animations, inLoop) {
        Animator.resetParticles(true);
        for (const animation of animations) {
            if (animation.animators?.effects) {
                animation.animators.effects.displayFrame(inLoop);
            }
        }
    }

    function stackedIkAnimator(
        animations,
        inLoop,
        controllerBlendValues = {},
        options = {},
    ) {
        const effectiveAnimations = animations.slice();
        if (autoApplyToggle?.value) {
            for (const anim of Animation.all) {
                if (
                    isIkSolveAnimation(anim) &&
                    !effectiveAnimations.includes(anim)
                ) {
                    effectiveAnimations.push(anim);
                }
            }
        }

        const baseAnims = [];
        const ikReadAnims = [];
        const ikSolveAnims = [];

        for (const anim of effectiveAnimations) {
            if (isIkReadAnimation(anim)) {
                ikReadAnims.push(anim);
            } else if (isIkSolveAnimation(anim)) {
                ikSolveAnims.push(anim);
            } else {
                baseAnims.push(anim);
            }
        }

        if (ikReadAnims.length === 0 && ikSolveAnims.length === 0) {
            return originalStackAnimations.call(
                this,
                animations,
                inLoop,
                controllerBlendValues,
                options,
            );
        }

        // Pair missing `ik_read.<chain>` passes automatically whenever `ik_solve.<chain>` is active.
        for (const solveAnim of ikSolveAnims) {
            const pairedRead = findMatchingIkRead(solveAnim);
            if (pairedRead && !ikReadAnims.includes(pairedRead)) {
                ikReadAnims.push(pairedRead);
            }
        }

        // Pass 1: base animations (including live gizmo edits on target/pole/ancestors).
        if (baseAnims.length > 0) {
            const baseOptions = Object.assign({}, options, { effects: false });
            originalStackAnimations.call(
                this,
                baseAnims,
                inLoop,
                controllerBlendValues,
                baseOptions,
            );
        }

        // Pass 2: sample Bedrock-space target/pole/ancestor offsets into Molang `v.ik_*`.
        for (const readAnim of ikReadAnims) {
            evaluateIkReadAnimation(readAnim, controllerBlendValues);
        }
        Animator.resetLastValues();

        // Pass 3: solve IK rotations onto chain bones only.
        for (const solveAnim of ikSolveAnims) {
            evaluateIkSolveAnimation(solveAnim, controllerBlendValues);
        }
        Canvas.scene.updateMatrixWorld();
        Animator.resetLastValues();

        if (options?.effects != false) {
            runAnimationEffects(
                [...baseAnims, ...ikReadAnims, ...ikSolveAnims],
                inLoop,
            );
        }
    }

    Plugin.register(PLUGIN_ID, {
        title: "Molang IK Preview",
        author: "Nusiq",
        icon: "accessibility_new",
        description:
            "Evaluates two-pass baked Molang IK (ik_read -> ik_solve) cleanly in Blockbench Animate preview.",
        version: "1.0.0",
        variant: "both",
        onload() {
            if (originalStackAnimations) return;

            autoApplyToggle = new Toggle("molang_ik_auto_apply", {
                name: "Auto-Apply Molang IK",
                description:
                    "Keep all loaded ik_solve animations active while previewing or editing other animations",
                icon: "accessibility_new",
                category: "animation",
                default: false,
                condition: { modes: ["animate"] },
                onChange() {
                    if (Modes.animate) Animator.preview();
                },
            });
            MenuBar.addAction(autoApplyToggle, "animation");

            originalStackAnimations = Animator.stackAnimations;
            Animator.stackAnimations = stackedIkAnimator;

            if (Modes.animate) Animator.preview();
        },
        onunload() {
            if (originalStackAnimations) {
                Animator.stackAnimations = originalStackAnimations;
                originalStackAnimations = null;
            }
            MenuBar.removeAction("animation.molang_ik_auto_apply");
            autoApplyToggle?.delete();
            autoApplyToggle = null;

            if (Modes.animate) Animator.preview();
        },
    });
})();
