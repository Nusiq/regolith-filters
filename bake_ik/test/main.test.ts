// @ts-types="npm:molangjs@1.7.1/types/index.d.ts"
import RawMolangParser from "npm:molangjs@1.7.1/dist/molang.esm.js";
import {
    assert,
    assertEquals,
    assertLess,
    assertThrows,
} from "jsr:@std/assert@^1";
import { dirname, fromFileUrl, join, resolve } from "jsr:@std/path@^1";
import {
    GeoBone,
    IkRigConfig,
    bakeIkConfigFile,
    generateIkAssets,
    getBedrockBindLocalPos,
    mcEulerToMat3,
    parseFilterArgs,
    patchEntityJson,
    resolveIkConfigPaths,
} from "../main.ts";

const MolangParser = RawMolangParser as unknown as {
    new (): RawMolangParser & { variables: Record<string, number> };
};

type Vec3 = [number, number, number];

const testDir = dirname(fromFileUrl(import.meta.url));
const filterDir = dirname(testDir);

function add3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot3(a: Vec3, b: Vec3) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function len3(v: Vec3) {
    return Math.hypot(v[0], v[1], v[2]);
}

function norm3(v: Vec3): Vec3 {
    const l = len3(v);
    return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0];
}

function mulMatVec(m: number[], v: Vec3): Vec3 {
    return [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
}

function mulMat3(a: number[], b: number[]) {
    const out = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
            out[r * 3 + c] =
                a[r * 3 + 0] * b[0 * 3 + c] +
                a[r * 3 + 1] * b[1 * 3 + c] +
                a[r * 3 + 2] * b[2 * 3 + c];
        }
    }
    return out;
}

/** Exact port of Blockbench's invertMolang from js/util/molang.ts to verify compatibility. */
function bbInvertMolang(molang: string) {
    const processReturn = (str: string, cb: (expr: string) => string) => {
        if (str.includes("return ")) {
            return str.replace(
                /return (.+?)(;|$)/g,
                (_m, expr: string, end: string) => `return ${cb(expr)}${end}`,
            );
        }
        const cleaned = str.replace(/;+$/, "");
        const idx = cleaned.lastIndexOf(";");
        if (idx === -1) {
            return cleaned.includes("=") ? cleaned + ";" + cb("") : cb(cleaned);
        }
        const before = cleaned.substring(0, idx);
        const after = cleaned.substring(idx + 1);
        return after.includes("=")
            ? cleaned + ";" + cb("")
            : before + ";" + cb(after);
    };
    return processReturn(molang, (expression: string) => {
        let invert = true;
        let depth = 0;
        let lastOp: string | undefined;
        let result = "";
        for (const char of expression) {
            if (!depth) {
                let op: string | undefined;
                let hadInput = true;
                if (char === "-" && lastOp !== "*" && lastOp !== "/") {
                    if (!invert && !lastOp) result += "+";
                    invert = false;
                    continue;
                } else if (char === " " || char === "\n") {
                    hadInput = false;
                } else if (char === "+" && lastOp !== "*" && lastOp !== "/") {
                    result += "-";
                    invert = false;
                    continue;
                } else if ("?:".includes(char)) {
                    invert = true;
                    op = char;
                } else if (invert) {
                    result += "-";
                    invert = false;
                } else if ("+-*/&|".includes(char)) {
                    op = char;
                }
                if (hadInput) lastOp = op;
            }
            if ("{([".includes(char)) depth++;
            else if ("})]".includes(char)) depth--;
            result += char;
        }
        return result;
    });
}

function makeConnectedArmGeo() {
    return {
        format_version: "1.12.0",
        "minecraft:geometry": [
            {
                description: { identifier: "geometry.connected_arm" },
                bones: [
                    { name: "root", pivot: [0, 0, 0] },
                    { name: "bone_1", parent: "root", pivot: [0, 2, 0] },
                    { name: "bone_2", parent: "bone_1", pivot: [0, 18, 0] },
                    { name: "bone_3", parent: "bone_2", pivot: [0, 34, 0] },
                    { name: "ik_tip", parent: "bone_3", pivot: [0, 48, 0] },
                    { name: "ik_target", parent: "root", pivot: [0, 26, -18] },
                    { name: "ik_pole", parent: "root", pivot: [0, 28, 18] },
                ],
            },
        ],
    };
}

function makeHumanoidGeo() {
    return {
        format_version: "1.12.0",
        "minecraft:geometry": [
            {
                description: { identifier: "geometry.humanoid" },
                bones: [
                    { name: "root", pivot: [0, 0, 0] },
                    { name: "upper_body", parent: "root", pivot: [0, 26, 0] },
                    {
                        name: "arm_right",
                        parent: "upper_body",
                        pivot: [-13, 47, 0],
                    },
                    {
                        name: "forearm_right",
                        parent: "arm_right",
                        pivot: [-13.5, 39, 0],
                    },
                    {
                        name: "wrist_right",
                        parent: "forearm_right",
                        pivot: [-13.5, 26, 0],
                    },
                    {
                        name: "arm_left",
                        parent: "upper_body",
                        pivot: [13, 47, 0],
                    },
                    {
                        name: "forearm_left",
                        parent: "arm_left",
                        pivot: [13.5, 39, 0],
                    },
                    {
                        name: "wrist_left",
                        parent: "forearm_left",
                        pivot: [13.5, 26, 0],
                    },
                    {
                        name: "ik_target_right",
                        parent: "upper_body",
                        pivot: [-13.5, 30, -12],
                    },
                    {
                        name: "ik_pole_right",
                        parent: "upper_body",
                        pivot: [-16, 39, 14],
                    },
                    {
                        name: "ik_target_left",
                        parent: "upper_body",
                        pivot: [13.5, 30, -12],
                    },
                    {
                        name: "ik_pole_left",
                        parent: "upper_body",
                        pivot: [16, 39, 14],
                    },
                ],
            },
        ],
    };
}

function makeCrossParentLegGeo() {
    return {
        format_version: "1.12.0",
        "minecraft:geometry": [
            {
                description: { identifier: "geometry.biped_leg" },
                bones: [
                    { name: "root", pivot: [0, 0, 0] },
                    { name: "all", parent: "root", pivot: [0, 0, 0] },
                    { name: "legs", parent: "all", pivot: [0, 26, 0] },
                    {
                        name: "thigh_left",
                        parent: "legs",
                        pivot: [5, 26, 0],
                    },
                    {
                        name: "shin_left",
                        parent: "thigh_left",
                        pivot: [5, 13, 0],
                    },
                    {
                        name: "foot_left",
                        parent: "shin_left",
                        pivot: [5, 0, 0],
                    },
                    {
                        name: "ik_target_foot",
                        parent: "root",
                        pivot: [5, 0, 0],
                    },
                    {
                        name: "ik_pole_knee",
                        parent: "root",
                        pivot: [5, 13, -12],
                    },
                ],
            },
        ],
    };
}

/** Runs forward kinematics across a parent->child bone chain using Bedrock rotation order. */
function runChainFk(
    bones: Array<{ pivot: Vec3; bindRotation: Vec3; segmentVec: Vec3 }>,
    solvedAngles: Vec3[],
) {
    const joints: Vec3[] = [bones[0].pivot];
    let worldRot = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let i = 0; i < bones.length; i++) {
        const b = bones[i];
        const a = solvedAngles[i];
        const localMat = mcEulerToMat3(
            b.bindRotation[0] + a[0],
            b.bindRotation[1] + a[1],
            b.bindRotation[2] + a[2],
        );
        worldRot = mulMat3(worldRot, localMat);
        joints.push(
            add3(joints[joints.length - 1], mulMatVec(worldRot, b.segmentVec)),
        );
    }
    return joints;
}

/** Evaluates a Molang solver string directly with `v.ik_<c>_*` inputs (without `ik_read`). */
function evalDirectSolve(
    solveMolang: string,
    prefix: string,
    boneCount: number,
    target: Vec3,
    pole?: Vec3,
) {
    const parser = new MolangParser();
    const varBase = prefix.replace(/^v\./, "variable.");
    parser.variables[`${varBase}r0x`] = 0;
    parser.variables[`${varBase}r0y`] = 0;
    parser.variables[`${varBase}r0z`] = 0;
    parser.variables[`${varBase}tx`] = target[0];
    parser.variables[`${varBase}ty`] = target[1];
    parser.variables[`${varBase}tz`] = target[2];
    if (pole) {
        parser.variables[`${varBase}px`] = pole[0];
        parser.variables[`${varBase}py`] = pole[1];
        parser.variables[`${varBase}pz`] = pole[2];
    }
    parser.parse(solveMolang);
    const angles: Vec3[] = [];
    for (let i = 0; i < boneCount; i++) {
        const rx = parser.variables[`${varBase}b${i}_rx`];
        const ry = parser.variables[`${varBase}b${i}_ry`];
        const rz = parser.variables[`${varBase}b${i}_rz`];
        assert(
            Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rz),
        );
        angles.push([rx, ry, rz]);
    }
    return angles;
}

interface BoneAnimState {
    position: Vec3;
    rotation: Vec3;
}

function evalScalarOrExpr(
    val: string | number,
    parser: any,
    qVars: Record<string, any>,
    thisVal: number,
) {
    if (typeof val === "number") return val;
    const res = parser.parse(val, { ...qVars, this: thisVal });
    assert(Number.isFinite(res), `Non-finite Molang result from "${val}"`);
    return res;
}

function evalChannelTuple(
    channel: any,
    time: number,
    animLength: number | undefined,
    loop: boolean | undefined,
    currentAcc: Vec3,
    parser: any,
    qVars: Record<string, any>,
): Vec3 {
    const evalRaw = (raw: any): Vec3 => {
        if (typeof raw === "number" || typeof raw === "string") {
            return [
                evalScalarOrExpr(raw, parser, qVars, currentAcc[0]),
                evalScalarOrExpr(raw, parser, qVars, currentAcc[1]),
                evalScalarOrExpr(raw, parser, qVars, currentAcc[2]),
            ];
        }
        return [
            evalScalarOrExpr(raw[0], parser, qVars, currentAcc[0]),
            evalScalarOrExpr(raw[1], parser, qVars, currentAcc[1]),
            evalScalarOrExpr(raw[2], parser, qVars, currentAcc[2]),
        ];
    };

    if (
        typeof channel === "number" ||
        typeof channel === "string" ||
        Array.isArray(channel)
    ) {
        return evalRaw(channel);
    }

    // Keyframe map { "0.0": [...], "1.0": [...], ... }
    const entries = Object.entries(channel)
        .map(([k, v]) => ({ time: Number(k), value: v }))
        .sort((a, b) => a.time - b.time);
    const len = animLength ?? entries[entries.length - 1].time;
    const t = loop && len > 0 ? ((time % len) + len) % len : time;

    if (t <= entries[0].time) return evalRaw(entries[0].value);
    const last = entries[entries.length - 1];
    if (t >= last.time) return evalRaw(last.value);

    for (let i = 0; i < entries.length - 1; i++) {
        const a = entries[i];
        const b = entries[i + 1];
        if (t >= a.time && t <= b.time) {
            const alpha =
                b.time > a.time ? (t - a.time) / (b.time - a.time) : 0;
            const va = evalRaw(a.value);
            const vb = evalRaw(b.value);
            return [
                va[0] + (vb[0] - va[0]) * alpha,
                va[1] + (vb[1] - va[1]) * alpha,
                va[2] + (vb[2] - va[2]) * alpha,
            ];
        }
    }
    return evalRaw(last.value);
}

/**
 * Simulates Bedrock's stacked animation pipeline across an ordered list of animations.
 * Initializes each bone at its Bedrock bind-local position/rotation so `this` includes the
 * bind pose, resets to bind pose on `override_previous_animation`, and returns animated deltas for FK.
 */
function simulateBedrockStack(
    boneMap: Map<string, GeoBone>,
    animations: Array<{ anim: any; assertZeroReturn?: boolean }>,
    initScripts: string[],
    time: number,
) {
    const parser = new MolangParser();
    const qVars = {
        "query.life_time": time,
        "query.anim_time": time,
        "query.property": () => 1,
    };
    for (const stmt of initScripts) {
        parser.parse(stmt, qVars);
    }

    const bindMap = new Map<string, BoneAnimState>();
    const boneState = new Map<string, BoneAnimState>();
    const getBind = (boneName: string): BoneAnimState => {
        let entry = bindMap.get(boneName);
        if (!entry) {
            const bone = boneMap.get(boneName);
            entry = bone
                ? {
                      position: getBedrockBindLocalPos(bone, boneMap),
                      rotation: [...(bone.rotation ?? [0, 0, 0])] as Vec3,
                  }
                : { position: [0, 0, 0], rotation: [0, 0, 0] };
            bindMap.set(boneName, entry);
        }
        return entry;
    };
    const getState = (boneName: string) => {
        let entry = boneState.get(boneName);
        if (!entry) {
            const bind = getBind(boneName);
            entry = {
                position: [...bind.position] as Vec3,
                rotation: [...bind.rotation] as Vec3,
            };
            boneState.set(boneName, entry);
        }
        return entry;
    };

    for (const { anim, assertZeroReturn } of animations) {
        const bones = anim.bones ?? {};
        for (const [boneName, channels] of Object.entries<any>(bones)) {
            const state = getState(boneName);
            const bind = getBind(boneName);
            for (const chan of ["position", "rotation"] as const) {
                if (channels[chan] === undefined) continue;
                const current = state[chan];
                const evalTuple = evalChannelTuple(
                    channels[chan],
                    time,
                    anim.animation_length,
                    anim.loop,
                    current,
                    parser,
                    qVars,
                );
                if (assertZeroReturn) {
                    assertLess(Math.abs(evalTuple[0]), 1e-6);
                    assertLess(Math.abs(evalTuple[1]), 1e-6);
                    assertLess(Math.abs(evalTuple[2]), 1e-6);
                }
                if (anim.override_previous_animation) {
                    state[chan] = add3(bind[chan], evalTuple);
                } else {
                    state[chan] = add3(current, evalTuple);
                }
            }
        }
    }

    const deltas = new Map<string, BoneAnimState>();
    for (const [boneName, state] of boneState.entries()) {
        const bind = getBind(boneName);
        deltas.set(boneName, {
            position: sub3(state.position, bind.position),
            rotation: sub3(state.rotation, bind.rotation),
        });
    }
    return deltas;
}

/** Computes exact hierarchical world-space coordinates for any point attached to a geo bone. */
function transformPointToWorld(
    pointInGeoSpace: Vec3,
    boneName: string | undefined,
    boneMap: Map<string, GeoBone>,
    boneState: Map<string, BoneAnimState>,
): Vec3 {
    const chain: GeoBone[] = [];
    let cur = boneName ? boneMap.get(boneName) : undefined;
    while (cur) {
        chain.push(cur);
        cur = cur.parent ? boneMap.get(cur.parent) : undefined;
    }
    let q: Vec3 = [pointInGeoSpace[0], pointInGeoSpace[1], pointInGeoSpace[2]];
    for (const bone of chain) {
        const p = bone.pivot ?? [0, 0, 0];
        const b = bone.rotation ?? [0, 0, 0];
        const anim = boneState.get(bone.name) ?? {
            position: [0, 0, 0] as Vec3,
            rotation: [0, 0, 0] as Vec3,
        };
        const r = mcEulerToMat3(
            b[0] + anim.rotation[0],
            b[1] + anim.rotation[1],
            b[2] + anim.rotation[2],
        );
        q = add3(add3(p, anim.position), mulMatVec(r, sub3(q, p)));
    }
    return q;
}

Deno.test(
    "Molang ZYX Euler extraction round-trips random and gimbal-lock matrices",
    () => {
        const parser = new MolangParser();
        const cases: Vec3[] = [
            [0, 0, 0],
            [45, 90, -25],
            [-30, -90, 60],
            [120, 89.999, -45],
        ];
        for (let i = 0; i < 60; i++) {
            cases.push([
                ((i * 73) % 360) - 180,
                ((i * 41) % 178) - 89,
                ((i * 97) % 360) - 180,
            ]);
        }
        const extractMolang =
            "t.ry=math.asin(math.clamp(-t.m20,-1,1));" +
            "t.cy=math.cos(t.ry);" +
            "math.abs(t.cy)>0.001?{t.rx=math.atan2(-t.m21,t.m22);t.rz=math.atan2(-t.m10,t.m00);}:{t.rx=math.atan2(t.m12,t.m11);t.rz=0;};";

        for (const [rx, ry, rz] of cases) {
            const m = mcEulerToMat3(rx, ry, rz);
            parser.resetVariables();
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    parser.variables[`temp.m${r}${c}`] = m[r * 3 + c];
                }
            }
            parser.parse(extractMolang);
            const mBack = mcEulerToMat3(
                parser.variables["temp.rx"],
                parser.variables["temp.ry"],
                parser.variables["temp.rz"],
            );
            for (let k = 0; k < 9; k++) {
                assertLess(Math.abs(m[k] - mBack[k]), 1e-4);
            }
        }
    },
);

Deno.test(
    "Generated ik_read and ik_solve Molang has no double dots, no scientific notation, and valid invertMolang",
    () => {
        const res = generateIkAssets(
            {
                namespace: "test",
                entity: "connected_arm",
                geometry: "connected_arm.geo.json",
                entityFile: "connected_arm.entity.json",
                chains: [
                    {
                        name: "arm",
                        bones: ["bone_1", "bone_2", "bone_3"],
                        endEffector: "ik_tip",
                        target: "ik_target",
                        poleTarget: "ik_pole",
                    },
                ],
            },
            makeConnectedArmGeo(),
        );

        const parser = new MolangParser();
        for (const anim of Object.values<any>(res.animationFile.animations)) {
            for (const boneData of Object.values<any>(anim.bones)) {
                for (const tuple of Object.values<any>(boneData)) {
                    for (const expr of tuple as Array<string | number>) {
                        if (typeof expr !== "string") continue;
                        assert(
                            !/\.\d*\./.test(expr),
                            `Double dot in expression: ${expr}`,
                        );
                        assert(
                            !/\de[+-]?\d/i.test(expr),
                            `Scientific notation in expression: ${expr}`,
                        );
                        const inverted = bbInvertMolang(expr);
                        parser.resetVariables();
                        const val = parser.parse(expr, { this: 2 });
                        const invVal = parser.parse(inverted, { this: 2 });
                        assert(Number.isFinite(val) && Number.isFinite(invVal));
                    }
                }
            }
        }
    },
);

Deno.test(
    "Analytic 2-bone solver with elbow X-hinge tracks targets and pole accurately",
    () => {
        const rig: IkRigConfig = {
            namespace: "test",
            entity: "humanoid",
            geometry: "humanoid.geo.json",
            entityFile: "humanoid.entity.json",
            chains: [
                {
                    name: "right_arm",
                    bones: [
                        "arm_right",
                        {
                            name: "forearm_right",
                            constraint: {
                                axes: ["x"],
                                limits: { x: [-150, 0] },
                            },
                        },
                    ],
                    endEffector: "wrist_right",
                    target: "ik_target_right",
                    poleTarget: "ik_pole_right",
                    solver: "analytic_2bone",
                },
            ],
        };
        const res = generateIkAssets(rig, makeHumanoidGeo());
        const chain = res.chains[0];
        assertEquals(chain.solver, "analytic_2bone");

        const targets: Array<[Vec3, Vec3]> = [
            [
                [-13.5, 30, -12],
                [-16, 39, 14],
            ],
            [
                [-8, 36, -10],
                [-20, 39, 14],
            ],
            [
                [-16, 40, -15],
                [-13.5, 39, 18],
            ],
            [
                [-13.5, 35, 10],
                [-13.5, 39, -15],
            ],
        ];

        for (const [target, pole] of targets) {
            const angles = evalDirectSolve(
                chain.solveMolang,
                chain.varPrefix,
                2,
                target,
                pole,
            );
            const rxElbow = angles[1][0];
            assert(
                rxElbow >= -150.001 && rxElbow <= 0.001,
                `Elbow X out of bounds: ${rxElbow}`,
            );
            assertEquals(angles[1][1], 0);
            assertEquals(angles[1][2], 0);

            const joints = runChainFk(chain.bones, angles);
            assertLess(len3(sub3(joints[2], target)), 0.01);

            const chordMid = add3(
                joints[0],
                sub3(joints[2], joints[0]).map((v) => v * 0.5) as Vec3,
            );
            const elbowOffset = norm3(sub3(joints[1], chordMid));
            const poleDir = norm3(sub3(pole, chordMid));
            assert(
                dot3(elbowOffset, poleDir) >= 0.4,
                `Expected elbow dot >= 0.4, got ${dot3(elbowOffset, poleDir)}`,
            );
        }

        // Also verify unconstrained 2-bone analytic solver reaches 3D targets
        const freeRes = generateIkAssets(
            {
                namespace: "test",
                entity: "humanoid_free",
                geometry: "humanoid.geo.json",
                entityFile: "humanoid.entity.json",
                chains: [
                    {
                        name: "right_arm",
                        bones: ["arm_right", "forearm_right"],
                        endEffector: "wrist_right",
                        target: "ik_target_right",
                        poleTarget: "ik_pole_right",
                        solver: "analytic_2bone",
                    },
                ],
            },
            makeHumanoidGeo(),
        );
        const freeChain = freeRes.chains[0];
        for (const [target, pole] of targets) {
            const angles = evalDirectSolve(
                freeChain.solveMolang,
                freeChain.varPrefix,
                2,
                target,
                pole,
            );
            const joints = runChainFk(freeChain.bones, angles);
            assertLess(len3(sub3(joints[2], target)), 0.01);
        }
    },
);

Deno.test(
    "FABRIK 3-bone connected solver reaches 3D targets and aligns with pole",
    () => {
        const res = generateIkAssets(
            {
                namespace: "test",
                entity: "connected_arm",
                geometry: "connected_arm.geo.json",
                entityFile: "connected_arm.entity.json",
                chains: [
                    {
                        name: "arm",
                        bones: ["bone_1", "bone_2", "bone_3"],
                        endEffector: "ik_tip",
                        target: "ik_target",
                        poleTarget: "ik_pole",
                        solver: "fabrik",
                        iterations: 10,
                    },
                ],
            },
            makeConnectedArmGeo(),
        );
        const chain = res.chains[0];
        assertEquals(chain.solver, "fabrik");

        const cases: Array<[Vec3, Vec3]> = [
            [
                [0, 26, -18],
                [0, 28, 18],
            ],
            [
                [18, 26, -12],
                [24, 28, 12],
            ],
            [
                [-14, 34, -8],
                [-20, 26, 20],
            ],
        ];

        for (const [target, pole] of cases) {
            const angles = evalDirectSolve(
                chain.solveMolang,
                chain.varPrefix,
                3,
                target,
                pole,
            );
            const joints = runChainFk(chain.bones, angles);
            assertLess(len3(sub3(joints[3], target)), 0.08);
        }
    },
);

Deno.test(
    "CCD constrained 3-bone solver respects axis and angle limits",
    () => {
        const res = generateIkAssets(
            {
                namespace: "test",
                entity: "ccd_arm",
                geometry: "connected_arm.geo.json",
                entityFile: "connected_arm.entity.json",
                chains: [
                    {
                        name: "arm",
                        bones: [
                            {
                                name: "bone_1",
                                constraint: {
                                    axes: ["x", "y"],
                                },
                            },
                            {
                                name: "bone_2",
                                constraint: {
                                    axes: ["x"],
                                    limits: { x: [-130, 130] },
                                },
                            },
                            {
                                name: "bone_3",
                                constraint: {
                                    axes: ["x"],
                                    limits: { x: [-130, 130] },
                                },
                            },
                        ],
                        endEffector: "ik_tip",
                        target: "ik_target",
                        poleTarget: "ik_pole",
                        solver: "ccd",
                        iterations: 16,
                    },
                ],
            },
            makeConnectedArmGeo(),
        );
        const chain = res.chains[0];
        assertEquals(chain.solver, "ccd");

        const targets: Vec3[] = [
            [0, 26, -18],
            [16, 26, -14],
            [-14, 30, -16],
            [0, 38, -22],
            [10, 20, 14],
        ];
        for (const target of targets) {
            const angles = evalDirectSolve(
                chain.solveMolang,
                chain.varPrefix,
                3,
                target,
                [0, 28, 18],
            );
            assertEquals(angles[0][2], 0);
            assert(angles[1][0] >= -130.001 && angles[1][0] <= 130.001);
            assertEquals(angles[1][1], 0);
            assertEquals(angles[1][2], 0);
            assert(angles[2][0] >= -130.001 && angles[2][0] <= 130.001);
            assertEquals(angles[2][1], 0);
            assertEquals(angles[2][2], 0);
            const joints = runChainFk(chain.bones, angles);
            assertLess(len3(sub3(joints[3], target)), 0.25);
        }
    },
);

Deno.test(
    "Cross-parent ancestor compensation keeps child chain pinned to root-parented target",
    () => {
        const geo = makeCrossParentLegGeo();
        const boneMap = new Map<string, GeoBone>();
        for (const bone of geo["minecraft:geometry"][0].bones as GeoBone[]) {
            boneMap.set(bone.name, bone);
        }

        const rig: IkRigConfig = {
            namespace: "test",
            entity: "biped",
            geometry: "biped.geo.json",
            entityFile: "biped.entity.json",
            chains: [
                {
                    name: "left_leg",
                    bones: [
                        "thigh_left",
                        {
                            name: "shin_left",
                            constraint: {
                                axes: ["x"],
                                limits: { x: [0, 150] },
                            },
                        },
                    ],
                    endEffector: "foot_left",
                    target: "ik_target_foot",
                    poleTarget: "ik_pole_knee",
                    solver: "analytic_2bone",
                },
            ],
        };
        const res = generateIkAssets(rig, geo);
        assertEquals(
            res.chains[0].capturedAncestors.map((a) => a.name),
            ["all", "legs"],
        );

        const userAnim = {
            loop: true,
            bones: {
                all: {
                    position: ["math.sin(q.anim_time*90)*3", 1.5, "-1"],
                    rotation: [12, -25, 8],
                },
                legs: {
                    position: [0.5, -1, 0.75],
                    rotation: [-10, 15, -6],
                },
                thigh_left: {
                    // Verify IK overrides prior leg rotation while compensating translation
                    position: [0.25, -0.4, 0.15],
                    rotation: [40, 20, -15],
                },
                ik_target_foot: {
                    position: [
                        "math.cos(q.anim_time*90)*2",
                        "3 + math.sin(q.anim_time*90)*2",
                        "-6",
                    ],
                },
                ik_pole_knee: {
                    position: [0, 2, -2],
                },
            },
        };

        const readAnim =
            res.animationFile.animations[
                "animation.test.biped.ik_read.left_leg"
            ];
        const solveAnim =
            res.animationFile.animations[
                "animation.test.biped.ik_solve.left_leg"
            ];

        for (const time of [0, 0.5, 1.0, 2.5]) {
            const state = simulateBedrockStack(
                boneMap,
                [
                    { anim: userAnim },
                    { anim: readAnim, assertZeroReturn: true },
                    { anim: solveAnim },
                ],
                res.entityInit,
                time,
            );

            const footWorld = transformPointToWorld(
                [5, 0, 0],
                "shin_left",
                boneMap,
                state,
            );
            const targetWorld = transformPointToWorld(
                [5, 0, 0],
                "ik_target_foot",
                boneMap,
                state,
            );
            assertLess(len3(sub3(footWorld, targetWorld)), 0.05);
        }
    },
);

Deno.test(
    "Real baked test project rig (connected_arm) satisfies Bedrock animation-stack FK tracking",
    () => {
        const armEvalTimes = [0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.5, 8.0];

        // connected_arm: target_demo -> ik_read.arm -> ik_solve.arm
        const geo = JSON.parse(
            Deno.readTextFileSync(
                join(testDir, "packs/RP/models/entity/connected_arm.geo.json"),
            ),
        );
        const userAnims = JSON.parse(
            Deno.readTextFileSync(
                join(
                    testDir,
                    "packs/RP/animations/connected_arm.animation.json",
                ),
            ),
        );
        const ikAnims = JSON.parse(
            Deno.readTextFileSync(
                join(
                    testDir,
                    "data/filter_tester/RP/animations/connected_arm.ik.animation.json",
                ),
            ),
        );
        const entityJson = JSON.parse(
            Deno.readTextFileSync(
                join(
                    testDir,
                    "data/filter_tester/RP/entity/connected_arm.entity.json",
                ),
            ),
        );

        const boneMap = new Map<string, GeoBone>();
        for (const bone of geo["minecraft:geometry"][0].bones as GeoBone[]) {
            boneMap.set(bone.name, bone);
        }
        const initScripts: string[] =
            entityJson["minecraft:client_entity"].description.scripts
                .initialize;
        const targetDemo =
            userAnims.animations["animation.test.connected_arm.target_demo"];
        const ikRead =
            ikAnims.animations["animation.test.connected_arm.ik_read.arm"];
        const ikSolve =
            ikAnims.animations["animation.test.connected_arm.ik_solve.arm"];

        for (const time of armEvalTimes) {
            const state = simulateBedrockStack(
                boneMap,
                [
                    { anim: targetDemo },
                    { anim: ikRead, assertZeroReturn: true },
                    { anim: ikSolve },
                ],
                initScripts,
                time,
            );
            const tipWorld = transformPointToWorld(
                [0, 48, 0],
                "bone_3",
                boneMap,
                state,
            );
            const targetWorld = transformPointToWorld(
                [0, 26, -18],
                "ik_target",
                boneMap,
                state,
            );
            assertLess(len3(sub3(tipWorld, targetWorld)), 0.2);
        }
    },
);

Deno.test(
    "patchEntityJson is idempotent, preserves user scripts/animations, and supports variables targetSource",
    () => {
        const config: IkRigConfig = {
            namespace: "test",
            entity: "connected_arm",
            geometry: "connected_arm.geo.json",
            entityFile: "connected_arm.entity.json",
            chains: [
                {
                    name: "arm",
                    bones: ["bone_1", "bone_2", "bone_3"],
                    endEffector: "ik_tip",
                    target: "ik_target",
                    poleTarget: "ik_pole",
                },
            ],
        };
        assertThrows(
            () =>
                generateIkAssets(
                    { ...config, namespace: "" },
                    makeConnectedArmGeo(),
                ),
            Error,
            "namespace",
        );
        const generated = generateIkAssets(config, makeConnectedArmGeo());
        const baseEntity = {
            format_version: "1.26.50",
            "minecraft:client_entity": {
                description: {
                    identifier: "test:connected_arm",
                    animations: {
                        idle: "animation.test.connected_arm.idle",
                        ik_target_demo:
                            "animation.test.connected_arm.ik_target_demo",
                        ik_read_stale:
                            "animation.test.connected_arm.ik_read.stale",
                        ik_solve_stale:
                            "animation.test.connected_arm.ik_solve.stale",
                        ik_ctrl_stale:
                            "controller.animation.test.connected_arm.ik.stale",
                        "ac.ik.stale":
                            "controller.animation.test.connected_arm.ik.stale",
                    },
                    scripts: {
                        initialize: ["v.user_flag=1;", "v.ik_arm_stale=99;"],
                        pre_animation: [
                            "v.user_bob=math.sin(q.life_time);",
                            "v.ik_arm_tx=0;v.ik_arm_ty=0;t.ik_dx=0;(v.ik_arm_enabled)?{t.ik_dx=1;};",
                        ],
                        animate: [
                            "idle",
                            "ik_ctrl_stale",
                            "ac.ik.stale",
                            { ik_target_demo: "1" },
                        ],
                    },
                },
            },
        };

        const once = patchEntityJson(baseEntity, generated, config);
        const twice = patchEntityJson(once, generated, config);
        assertEquals(once, twice);

        const desc = once["minecraft:client_entity"].description;
        assertEquals(desc.animations.idle, "animation.test.connected_arm.idle");
        assertEquals(
            desc.animations.ik_target_demo,
            "animation.test.connected_arm.ik_target_demo",
        );
        assertEquals(desc.animations.ik_read_stale, undefined);
        assertEquals(desc.animations.ik_solve_stale, undefined);
        assertEquals(desc.animations.ik_ctrl_stale, undefined);
        assertEquals(desc.animations["ac.ik.stale"], undefined);
        assertEquals(
            desc.animations["ac.ik.arm"],
            "controller.animation.test.connected_arm.ik.arm",
        );
        assertEquals(desc.scripts.animate, [
            "idle",
            { ik_target_demo: "1" },
            "ac.ik.arm",
        ]);
        assertEquals(desc.scripts.initialize[0], "v.user_flag=1;");
        assertEquals(desc.scripts.pre_animation, [
            "v.user_bob=math.sin(q.life_time);",
        ]);

        // targetSource: "variables" must omit ik_read and r0x/r0y/r0z
        const varRes = generateIkAssets(
            {
                ...config,
                chains: [{ ...config.chains[0], targetSource: "variables" }],
            },
            makeConnectedArmGeo(),
        );
        assertEquals(
            varRes.animationFile.animations[
                "animation.test.connected_arm.ik_read.arm"
            ],
            undefined,
        );
        assertEquals(varRes.entityAnimations.ik_read_arm, undefined);
        assertEquals(
            varRes.controllerFile!.animation_controllers[
                "controller.animation.test.connected_arm.ik.arm"
            ].states.enabled.animations,
            ["ik_solve_arm"],
        );
        assert(
            !varRes.entityInit.some((s) => s.includes("r0x=")),
            "variables targetSource should not emit r0x/r0y/r0z",
        );

        const ctrlStates = (enableCondition?: string) => {
            const res = generateIkAssets(
                {
                    ...config,
                    chains: [
                        {
                            ...config.chains[0],
                            ...(enableCondition ? { enableCondition } : {}),
                        },
                    ],
                },
                makeConnectedArmGeo(),
            );
            return res.controllerFile!.animation_controllers[
                "controller.animation.test.connected_arm.ik.arm"
            ].states;
        };
        assertEquals(ctrlStates().enabled.transitions, [
            { disabled: "!v.ik_arm_enabled" },
        ]);
        assertEquals(
            ctrlStates("q.property('test:ik_enabled')").enabled.transitions,
            [{ disabled: "!q.property('test:ik_enabled')" }],
        );
        assertEquals(ctrlStates("v.a && v.b").enabled.transitions, [
            { disabled: "!(v.a && v.b)" },
        ]);
    },
);

Deno.test(
    "ik.schema.json matches all *.ik.json configs under test/data/",
    () => {
        const schemaPath = resolve(filterDir, "data/ik.schema.json");
        const schema = JSON.parse(Deno.readTextFileSync(schemaPath));
        const topProps = schema.properties ?? {};
        const chainSchema = schema.definitions?.IkChainConfig;

        assert(topProps.$schema, "schema missing $schema property");
        assert(topProps.namespace, "schema missing namespace property");
        assert(topProps.entity, "schema missing entity property");
        assert(topProps.geometry, "schema missing geometry property");
        assert(topProps.entityFile, "schema missing entityFile property");
        assert(
            topProps.generateController,
            "schema missing generateController property",
        );
        assertEquals(topProps.generateController.type, "boolean");
        assertEquals(topProps.generateController.default, true);
        assert(topProps.chains, "schema missing chains property");
        assert(
            (schema.required as string[]).includes("namespace"),
            "schema must require namespace",
        );
        assert(
            (schema.required as string[]).includes("entityFile"),
            "schema must require entityFile",
        );
        assert(
            chainSchema?.properties,
            "schema missing IkChainConfig definition",
        );

        const allowedTopKeys = new Set(Object.keys(topProps));
        const allowedChainKeys = new Set(Object.keys(chainSchema.properties));

        const ikFiles: string[] = [];
        const walk = (dir: string) => {
            for (const entry of Deno.readDirSync(dir)) {
                const full = join(dir, entry.name);
                if (entry.isDirectory) walk(full);
                else if (entry.isFile && entry.name.endsWith(".ik.json")) {
                    ikFiles.push(full);
                }
            }
        };
        walk(join(testDir, "data"));
        assert(ikFiles.length >= 1, "Expected at least 1 .ik.json config");

        for (const filePath of ikFiles) {
            const cfg = JSON.parse(Deno.readTextFileSync(filePath));
            if (cfg.$schema !== undefined) {
                assert(
                    typeof cfg.$schema === "string" && cfg.$schema.length > 0,
                    `${filePath} $schema must be a non-empty string`,
                );
                assertEquals(
                    resolve(dirname(filePath), cfg.$schema),
                    schemaPath,
                );
            }

            for (const reqKey of schema.required as string[]) {
                assert(
                    cfg[reqKey] !== undefined,
                    `${filePath} missing required key "${reqKey}"`,
                );
            }
            for (const key of Object.keys(cfg)) {
                assert(
                    allowedTopKeys.has(key),
                    `${filePath} has unknown top-level key "${key}"`,
                );
            }
            for (const chain of cfg.chains) {
                for (const reqKey of chainSchema.required as string[]) {
                    assert(
                        chain[reqKey] !== undefined,
                        `${filePath} chain missing required key "${reqKey}"`,
                    );
                }
                for (const key of Object.keys(chain)) {
                    assert(
                        allowedChainKeys.has(key),
                        `${filePath} chain "${chain.name}" has unknown key "${key}"`,
                    );
                }
            }
        }
    },
);

Deno.test(
    "Root-level target bones and non-zero bind rotation ancestors respect Bedrock `this` offsets",
    () => {
        const geo = {
            format_version: "1.12.0",
            "minecraft:geometry": [
                {
                    description: { identifier: "geometry.rotated_anc" },
                    bones: [
                        {
                            name: "hips",
                            pivot: [0, 20, 0],
                            rotation: [15, -20, 10],
                        },
                        {
                            name: "upper_arm",
                            parent: "hips",
                            pivot: [4, 30, 0],
                        },
                        {
                            name: "forearm",
                            parent: "upper_arm",
                            pivot: [4, 20, 0],
                        },
                        {
                            name: "hand",
                            parent: "forearm",
                            pivot: [4, 10, 0],
                        },
                        {
                            name: "world_target",
                            pivot: [4, 18, -8],
                        },
                        {
                            name: "world_pole",
                            pivot: [4, 22, 12],
                        },
                    ],
                },
            ],
        };

        const boneMap = new Map<string, GeoBone>();
        for (const bone of geo["minecraft:geometry"][0].bones as GeoBone[]) {
            boneMap.set(bone.name, bone);
        }

        const rig: IkRigConfig = {
            namespace: "test",
            entity: "rotated_anc",
            geometry: "rotated_anc.geo.json",
            entityFile: "rotated_anc.entity.json",
            chains: [
                {
                    name: "arm",
                    bones: [
                        "upper_arm",
                        {
                            name: "forearm",
                            constraint: {
                                axes: ["x"],
                                limits: { x: [-150, 0] },
                            },
                        },
                    ],
                    endEffector: "hand",
                    target: "world_target",
                    poleTarget: "world_pole",
                    solver: "analytic_2bone",
                },
            ],
        };

        const res = generateIkAssets(rig, geo);
        assertEquals(
            res.chains[0].capturedAncestors.map((a) => a.name),
            ["hips"],
        );

        const readAnim =
            res.animationFile.animations[
                "animation.test.rotated_anc.ik_read.arm"
            ];
        const solveAnim =
            res.animationFile.animations[
                "animation.test.rotated_anc.ik_solve.arm"
            ];

        const userAnim = {
            loop: true,
            bones: {
                hips: {
                    position: ["math.sin(q.anim_time*90)*2", 1.5, -1],
                    rotation: [-5, 18, -4],
                },
                world_target: {
                    position: ["math.cos(q.anim_time*90)*3", -2, 2],
                },
                world_pole: {
                    position: [1, 2, 0],
                },
            },
        };

        for (const time of [0, 0.5, 1.0, 2.0]) {
            const state = simulateBedrockStack(
                boneMap,
                [
                    { anim: userAnim },
                    { anim: readAnim, assertZeroReturn: true },
                    { anim: solveAnim },
                ],
                res.entityInit,
                time,
            );

            const handWorld = transformPointToWorld(
                [4, 10, 0],
                "forearm",
                boneMap,
                state,
            );
            const targetWorld = transformPointToWorld(
                [4, 18, -8],
                "world_target",
                boneMap,
                state,
            );
            assertLess(len3(sub3(handWorld, targetWorld)), 0.05);
        }
    },
);

Deno.test(
    "resolveIkConfigPaths requires entityFile and resolves relative paths",
    () => {
        const configPath = "data/bake_ik/nested/humanoid.ik.json";
        const baseConfig = {
            namespace: "test",
            entity: "humanoid",
            geometry: "../blockbench/humanoid.geo.json",
            chains: [
                {
                    name: "left_arm",
                    bones: ["arm_left", "forearm_left"],
                    target: "arm_left_ik_target",
                },
            ],
        };

        assertThrows(
            () =>
                resolveIkConfigPaths(
                    configPath,
                    baseConfig as unknown as IkRigConfig,
                ),
            Error,
            "entityFile",
        );
        assertThrows(
            () =>
                resolveIkConfigPaths(configPath, {
                    ...baseConfig,
                    entityFile: "",
                }),
            Error,
            "entityFile",
        );

        const resolved = resolveIkConfigPaths(configPath, {
            ...baseConfig,
            entityFile: "../humanoid.entity.json",
        });
        assertEquals(
            resolved.geoPath,
            resolve("data/bake_ik/blockbench/humanoid.geo.json"),
        );
        assertEquals(
            resolved.entityPath,
            resolve("data/bake_ik/humanoid.entity.json"),
        );
        assertEquals(
            resolved.animOutPath,
            resolve("data/bake_ik/nested/humanoid.ik.animation.json"),
        );
        assertEquals(
            resolved.ctrlOutPath,
            resolve("data/bake_ik/nested/humanoid.ik.rp_ac.json"),
        );

        const workRoot = resolve("/tmp/regolith-work");
        const prefixed = resolveIkConfigPaths(
            "data/nested/mob.ik.json",
            {
                ...baseConfig,
                geometry: ":RP/models/entity/mob.geo.json",
                entityFile: ":RP/entity/mob.entity.json",
                animationOutput: ":BP/scripts/mob.ik.animation.json",
                controllerOutput: ":data/shared/mob.ik.rp_ac.json",
            },
            workRoot,
        );
        assertEquals(
            prefixed.geoPath,
            resolve(workRoot, "RP/models/entity/mob.geo.json"),
        );
        assertEquals(
            prefixed.entityPath,
            resolve(workRoot, "RP/entity/mob.entity.json"),
        );
        assertEquals(
            prefixed.animOutPath,
            resolve(workRoot, "BP/scripts/mob.ik.animation.json"),
        );
        assertEquals(
            prefixed.ctrlOutPath,
            resolve(workRoot, "data/shared/mob.ik.rp_ac.json"),
        );

        const unprefixed = resolveIkConfigPaths(
            "data/nested/mob.ik.json",
            {
                ...baseConfig,
                geometry: "mob.geo.json",
                entityFile: "../mob.entity.json",
            },
            workRoot,
        );
        assertEquals(
            unprefixed.geoPath,
            resolve(workRoot, "data/nested/mob.geo.json"),
        );
        assertEquals(
            unprefixed.entityPath,
            resolve(workRoot, "data/mob.entity.json"),
        );

        assertThrows(
            () =>
                resolveIkConfigPaths(
                    configPath,
                    {
                        ...baseConfig,
                        geometry: ":",
                        entityFile: "mob.entity.json",
                    },
                    workRoot,
                ),
            Error,
            "empty root-relative path",
        );
    },
);

Deno.test(
    "parseFilterArgs supports CLI flags, explicit paths, and Regolith JSON settings",
    () => {
        assertEquals(parseFilterArgs([]), {
            dryRun: false,
            showHelp: false,
            targets: [],
        });

        assertEquals(
            parseFilterArgs([
                "--dry-run",
                "data/bake_ik/connected_arm.ik.json",
            ]),
            {
                dryRun: true,
                showHelp: false,
                targets: ["data/bake_ik/connected_arm.ik.json"],
            },
        );

        assertEquals(
            parseFilterArgs([
                JSON.stringify({
                    dryRun: true,
                    targets: ["data/bake_ik/my_mob.ik.json"],
                }),
                "--help",
            ]),
            {
                dryRun: true,
                showHelp: true,
                targets: ["data/bake_ik/my_mob.ik.json"],
            },
        );

        assertThrows(() => parseFilterArgs(["--bogus"]), Error, "Unknown");
    },
);

Deno.test(
    "generateController: false skips controller output and ac.ik.* entries",
    () => {
        const config: IkRigConfig = {
            namespace: "test",
            entity: "connected_arm",
            geometry: "connected_arm.geo.json",
            entityFile: "connected_arm.entity.json",
            controllerOutput: "custom.rp_ac.json",
            generateController: false,
            chains: [
                {
                    name: "arm",
                    bones: ["bone_1", "bone_2", "bone_3"],
                    endEffector: "ik_tip",
                    target: "ik_target",
                    poleTarget: "ik_pole",
                },
            ],
        };

        const res = generateIkAssets(config, makeConnectedArmGeo());
        assertEquals(res.controllerFile, undefined);
        assertEquals(res.entityAnimate, []);
        assertEquals(res.entityAnimations, {
            ik_read_arm: "animation.test.connected_arm.ik_read.arm",
            ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
        });
        assert(
            !res.entityInit.some((s) => s.includes("ik_arm_enabled=")),
            "generateController: false should not emit v.ik_<chain>_enabled",
        );
        assertEquals(res.chains[0].controllerId, undefined);
        assertEquals(res.chains[0].controllerAlias, undefined);

        const varRes = generateIkAssets(
            {
                ...config,
                chains: [{ ...config.chains[0], targetSource: "variables" }],
            },
            makeConnectedArmGeo(),
        );
        assertEquals(varRes.controllerFile, undefined);
        assertEquals(varRes.entityAnimations, {
            ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
        });

        const resolved = resolveIkConfigPaths(
            "data/bake_ik/connected_arm.ik.json",
            config,
        );
        assertEquals(resolved.ctrlOutPath, undefined);

        const existingWithAc = {
            format_version: "1.26.50",
            "minecraft:client_entity": {
                description: {
                    identifier: "test:connected_arm",
                    animations: {
                        idle: "animation.test.connected_arm.idle",
                        "ac.ik.arm":
                            "controller.animation.test.connected_arm.ik.arm",
                    },
                    scripts: {
                        initialize: ["v.user=1;", "v.ik_arm_enabled=1;"],
                        animate: ["idle", "ac.ik.arm"],
                    },
                },
            },
        };
        const stripped = patchEntityJson(existingWithAc, res, config);
        const strippedDesc = stripped["minecraft:client_entity"].description;
        assertEquals(strippedDesc.animations, {
            idle: "animation.test.connected_arm.idle",
            ik_read_arm: "animation.test.connected_arm.ik_read.arm",
            ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
        });
        assertEquals(strippedDesc.scripts.animate, ["idle"]);
        assertEquals(strippedDesc.scripts.initialize[0], "v.user=1;");
        assert(
            !strippedDesc.scripts.initialize.some((s: string) =>
                s.includes("ik_arm_enabled="),
            ),
        );

        const minimal = patchEntityJson({}, res, config);
        assertEquals(minimal.format_version, undefined);
        const minimalDesc = minimal["minecraft:client_entity"].description;
        assertEquals(minimalDesc.animations, {
            ik_read_arm: "animation.test.connected_arm.ik_read.arm",
            ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
        });
        assertEquals(minimalDesc.scripts.animate, undefined);
        assert(Array.isArray(minimalDesc.scripts.initialize));
    },
);

Deno.test(
    "bakeIkConfigFile creates minimal entityFile when missing and honors generateController: false",
    () => {
        const tempDir = Deno.makeTempDirSync({ prefix: "bake_ik_test_" });
        try {
            const geoPath = join(tempDir, "connected_arm.geo.json");
            Deno.writeTextFileSync(
                geoPath,
                JSON.stringify(makeConnectedArmGeo(), null, "\t"),
            );

            // 1. Dry-run on a missing entityFile creates no files or directories.
            const dryConfigPath = join(tempDir, "dry.ik.json");
            const dryEntityPath = join(tempDir, "missing_dry/arm.entity.json");
            Deno.writeTextFileSync(
                dryConfigPath,
                JSON.stringify({
                    namespace: "test",
                    entity: "connected_arm",
                    geometry: "connected_arm.geo.json",
                    entityFile: "missing_dry/arm.entity.json",
                    chains: [
                        {
                            name: "arm",
                            bones: ["bone_1", "bone_2", "bone_3"],
                            endEffector: "ik_tip",
                            target: "ik_target",
                            poleTarget: "ik_pole",
                        },
                    ],
                }),
            );
            const dryRes = bakeIkConfigFile(dryConfigPath, { dryRun: true });
            assertEquals(dryRes.entityCreated, true);
            assertEquals(dryRes.entityPath, dryEntityPath);
            for (const p of [
                join(tempDir, "missing_dry"),
                dryRes.animationPath,
                dryRes.controllerPath!,
                dryEntityPath,
            ]) {
                assertThrows(() => Deno.statSync(p), Deno.errors.NotFound);
            }

            // 2. Missing entityFile with default generateController creates minimal entity JSON + controller, then updates idempotently.
            const defaultConfigPath = join(tempDir, "default.ik.json");
            Deno.writeTextFileSync(
                defaultConfigPath,
                JSON.stringify({
                    namespace: "test",
                    entity: "connected_arm",
                    geometry: "connected_arm.geo.json",
                    entityFile: "nested/default_arm.entity.json",
                    chains: [
                        {
                            name: "arm",
                            bones: ["bone_1", "bone_2", "bone_3"],
                            endEffector: "ik_tip",
                            target: "ik_target",
                            poleTarget: "ik_pole",
                        },
                    ],
                }),
            );
            const first = bakeIkConfigFile(defaultConfigPath);
            assertEquals(first.entityCreated, true);
            assert(first.controllerPath !== undefined);
            Deno.statSync(first.animationPath);
            Deno.statSync(first.controllerPath);
            const firstEntityText = Deno.readTextFileSync(first.entityPath);
            const firstEntityJson = JSON.parse(firstEntityText);
            assertEquals(firstEntityJson.format_version, undefined);
            assertEquals(
                firstEntityJson["minecraft:client_entity"].description
                    .animations,
                {
                    ik_read_arm: "animation.test.connected_arm.ik_read.arm",
                    ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
                    "ac.ik.arm":
                        "controller.animation.test.connected_arm.ik.arm",
                },
            );
            assertEquals(
                firstEntityJson["minecraft:client_entity"].description.scripts
                    .animate,
                ["ac.ik.arm"],
            );

            const second = bakeIkConfigFile(defaultConfigPath);
            assertEquals(second.entityCreated, false);
            assertEquals(second.patchedEntity, first.patchedEntity);
            assertEquals(
                Deno.readTextFileSync(second.entityPath),
                firstEntityText,
            );

            // 3. Missing entityFile + generateController: false skips .rp_ac.json and scripts.animate.
            const noCtrlDir = join(tempDir, "nocontroller");
            Deno.mkdirSync(noCtrlDir, { recursive: true });
            const noCtrlConfigPath = join(noCtrlDir, "arm.ik.json");
            Deno.writeTextFileSync(
                noCtrlConfigPath,
                JSON.stringify({
                    namespace: "test",
                    entity: "connected_arm",
                    geometry: "../connected_arm.geo.json",
                    entityFile: "entity/arm.entity.json",
                    generateController: false,
                    chains: [
                        {
                            name: "arm",
                            bones: ["bone_1", "bone_2", "bone_3"],
                            endEffector: "ik_tip",
                            target: "ik_target",
                            poleTarget: "ik_pole",
                        },
                    ],
                }),
            );
            const noCtrl = bakeIkConfigFile(noCtrlConfigPath);
            assertEquals(noCtrl.entityCreated, true);
            assertEquals(noCtrl.controllerPath, undefined);
            Deno.statSync(noCtrl.animationPath);
            assertThrows(
                () => Deno.statSync(join(noCtrlDir, "connected_arm.ik.rp_ac.json")),
                Deno.errors.NotFound,
            );
            const noCtrlEntity = JSON.parse(
                Deno.readTextFileSync(noCtrl.entityPath),
            );
            assertEquals(noCtrlEntity.format_version, undefined);
            assertEquals(
                noCtrlEntity["minecraft:client_entity"].description.animations,
                {
                    ik_read_arm: "animation.test.connected_arm.ik_read.arm",
                    ik_solve_arm: "animation.test.connected_arm.ik_solve.arm",
                },
            );
            assertEquals(
                noCtrlEntity["minecraft:client_entity"].description.scripts
                    .animate,
                undefined,
            );

            // 4. Existing malformed entity JSON reports parse error rather than silently overwriting.
            const badEntityPath = join(tempDir, "bad.entity.json");
            const badConfigPath = join(tempDir, "bad.ik.json");
            Deno.writeTextFileSync(badEntityPath, "{ invalid json");
            Deno.writeTextFileSync(
                badConfigPath,
                JSON.stringify({
                    namespace: "test",
                    entity: "connected_arm",
                    geometry: "connected_arm.geo.json",
                    entityFile: "bad.entity.json",
                    chains: [
                        {
                            name: "arm",
                            bones: ["bone_1", "bone_2", "bone_3"],
                            endEffector: "ik_tip",
                            target: "ik_target",
                            poleTarget: "ik_pole",
                        },
                    ],
                }),
            );
            assertThrows(
                () => bakeIkConfigFile(badConfigPath),
                Error,
                "Failed to parse entity JSON",
            );
        } finally {
            Deno.removeSync(tempDir, { recursive: true });
        }
    },
);
