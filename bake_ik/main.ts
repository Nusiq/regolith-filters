import {
    dirname,
    isAbsolute,
    join,
    relative,
    resolve,
} from "jsr:@std/path@^1.0.9";
import * as JSONC from "jsr:@std/jsonc@^1.0.2";

export type IkAxis = "x" | "y" | "z";

export interface IkBoneConstraint {
    /** Allowed rotation axes for this bone (defaults to all 3 axes). */
    axes?: IkAxis[];
    /** Per-axis angle limits in degrees `[min, max]`. */
    limits?: Partial<Record<IkAxis, [number, number]>>;
}

export type IkBoneSpec =
    | string
    | {
          name: string;
          constraint?: IkBoneConstraint;
      };

export interface IkChainConfig {
    /** Short chain identifier (e.g. "right_arm", "arm"). */
    name: string;
    /** Ordered root-to-tip list of parent->child bones included in IK. */
    bones: IkBoneSpec[];
    /** Child bone or locator marking the end effector tip of the last bone. */
    endEffector?: string;
    /** Explicit rest-space tip offset from the last bone's pivot if no endEffector is given. */
    tipOffset?: [number, number, number];
    /** Bone in geometry acting as the IK target. */
    target: string;
    /** Optional bone in geometry acting as the pole target (elbow/knee direction). */
    poleTarget?: string;
    /** Roll offset around the root->target axis in degrees (default 0). */
    poleAngle?: number;
    /** Optional per-bone constraints keyed by bone name (merged with inline bone constraints). */
    constraints?: Record<string, IkBoneConstraint>;
    /** Solver algorithm ("auto" selects analytic_2bone for 2-bone chains, fabrik/ccd for >=3). */
    solver?: "auto" | "analytic_2bone" | "fabrik" | "ccd";
    /** Iteration count for iterative solvers (FABRIK default 8, CCD default 10). */
    iterations?: number;
    /** Molang condition enabling this chain (default `v.ik_<chain>_enabled`). */
    enableCondition?: string;
    /** Initial value for `v.ik_<chain>_enabled` when using default enableCondition (default true). */
    defaultEnabled?: boolean;
    /** Controller cross-fade duration in seconds (default 0.15). */
    blendTransition?: number;
    /** Whether IK solve overrides lower-priority animations on IK bones (default true). */
    overridePreviousAnimation?: boolean;
    /** Target tracking source ("bone" reads target/pole bone animation offsets via `this`; "variables" reads `v.ik_*_tx/ty/tz` directly). */
    targetSource?: "bone" | "variables";
}

export interface IkRigConfig {
    /** Optional JSON Schema reference for editor validation and autocomplete. */
    $schema?: string;
    /** Pack namespace used inside generated animation and controller IDs. */
    namespace: string;
    /** Entity short name used for output filenames and animation IDs (e.g. "humanoid"). */
    entity: string;
    /** Path to geometry JSON relative to config file. */
    geometry: string;
    /** Geometry identifier when .geo.json defines multiple geometries. */
    geometryId?: string;
    /** Client entity file path to patch. */
    entityFile: string;
    /** Output animation file path (default `${entity}.ik.animation.json`). */
    animationOutput?: string;
    /** Output animation controller file path (default `${entity}.ik.rp_ac.json`). */
    controllerOutput?: string;
    /** Whether to generate an animation controller file and register ac.ik.* entries (default true). */
    generateController?: boolean;
    /** IK chains attached to this entity. */
    chains: IkChainConfig[];
}

export interface GeoBone {
    name: string;
    parent?: string;
    pivot?: Vec3;
    rotation?: Vec3;
    locators?: Record<string, Vec3 | { offset?: Vec3 }>;
}

export interface NormalizedConstraint {
    axes: Set<IkAxis>;
    limits: Partial<Record<IkAxis, [number, number]>>;
}

export interface ResolvedBone {
    name: string;
    pivot: Vec3;
    bindRotation: Vec3;
    segmentVec: Vec3;
    segmentLength: number;
    constraint: NormalizedConstraint;
}

export interface GeneratedChainInfo {
    name: string;
    varPrefix: string;
    solver: "analytic_2bone" | "fabrik" | "ccd";
    targetSource: "bone" | "variables";
    solveMolang: string;
    readAnimationId?: string;
    solveAnimationId: string;
    controllerId?: string;
    readAlias?: string;
    solveAlias: string;
    controllerAlias?: string;
    bones: ResolvedBone[];
    endEffectorPos: Vec3;
    targetRest: Vec3;
    rawTargetRest: Vec3;
    poleRest?: Vec3;
    rawPoleRest?: Vec3;
    capturedAncestors: Array<{
        name: string;
        stem: string;
        bindRotation: Vec3;
    }>;
}

export interface IkGenerationResult {
    animationFile: Record<string, any>;
    controllerFile?: Record<string, any>;
    entityInit: string[];
    entityAnimations: Record<string, string>;
    entityAnimate: string[];
    chains: GeneratedChainInfo[];
}

type Vec3 = [number, number, number];
type Mat3 = [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
];

/** Compact Molang template literal tag: strips blank lines and `//` comments. */
export function molang(strings: TemplateStringsArray, ...values: unknown[]) {
    const joined = strings.reduce((acc, str, i) => {
        const value = values[i];
        return acc + str + (value !== undefined ? String(value) : "");
    }, "");
    return joined
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("//"))
        .join("");
}

/** Formats numbers without scientific notation (required by Blockbench's molangjs). */
export function fmtNum(value: number) {
    if (!Number.isFinite(value) || Math.abs(value) < 0.000001) {
        return "0";
    }
    const fixed = value.toFixed(5).replace(/\.?0+$/, "");
    return fixed === "-0" ? "0" : fixed;
}

function sanitizeIdent(name: string) {
    const cleaned = name
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "");
    return cleaned || "chain";
}

function sub3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale3(v: Vec3, s: number): Vec3 {
    return [v[0] * s, v[1] * s, v[2] * s];
}

/**
 * Bedrock Molang `this` on a bone animation starts from the bone's bind-pose local transform:
 * `pivot - parent.pivot` for child bones, and `pivot - [0, 24, 0]` for top-level root bones.
 */
export function getBedrockBindLocalPos(
    bone: GeoBone,
    boneMap: Map<string, GeoBone>,
): Vec3 {
    const p: Vec3 = bone.pivot ?? [0, 0, 0];
    if (bone.parent) {
        const parent = boneMap.get(bone.parent);
        if (parent) {
            const pp: Vec3 = parent.pivot ?? [0, 0, 0];
            return sub3(p, pp);
        }
    }
    return [p[0], p[1] - 24, p[2]];
}

function dot3(a: Vec3, b: Vec3) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}

function len3(v: Vec3) {
    return Math.hypot(v[0], v[1], v[2]);
}

function norm3(v: Vec3): Vec3 {
    const l = len3(v);
    if (l < 1e-8) {
        return [0, 1, 0];
    }
    return [v[0] / l, v[1] / l, v[2] / l];
}

function degToRad(deg: number) {
    return (deg * Math.PI) / 180;
}

/** Bedrock Euler rotation matrix: M_mc(rx, ry, rz) = Rz(-rz) * Ry(+ry) * Rx(-rx). */
export function mcEulerToMat3(
    rxDeg: number,
    ryDeg: number,
    rzDeg: number,
): Mat3 {
    const cx = Math.cos(degToRad(rxDeg));
    const sx = Math.sin(degToRad(rxDeg));
    const cy = Math.cos(degToRad(ryDeg));
    const sy = Math.sin(degToRad(ryDeg));
    const cz = Math.cos(degToRad(rzDeg));
    const sz = Math.sin(degToRad(rzDeg));
    return [
        cz * cy,
        -cz * sy * sx + sz * cx,
        cz * sy * cx + sz * sx,
        -sz * cy,
        sz * sy * sx + cz * cx,
        -sz * sy * cx + cz * sx,
        -sy,
        -cy * sx,
        cy * cx,
    ];
}

function mulMatVec(m: Mat3, v: Vec3): Vec3 {
    return [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
}

function transposeMat3(m: Mat3): Mat3 {
    return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function rotateAroundAxis(v: Vec3, axisUnit: Vec3, angleDeg: number): Vec3 {
    const rad = degToRad(angleDeg);
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const kCrossV = cross3(axisUnit, v);
    const kDotV = dot3(axisUnit, v);
    return add3(
        add3(scale3(v, c), scale3(kCrossV, s)),
        scale3(axisUnit, kDotV * (1 - c)),
    );
}

function axisGenerator(axis: IkAxis): Vec3 {
    switch (axis) {
        case "x":
            return [-1, 0, 0];
        case "y":
            return [0, 1, 0];
        case "z":
            return [0, 0, -1];
    }
}

function defaultPerp(u: Vec3): Vec3 {
    const ref: Vec3 = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    return norm3(cross3(ref, u));
}

function normalizeConstraint(
    inline?: IkBoneConstraint,
    mapped?: IkBoneConstraint,
): NormalizedConstraint {
    const merged: IkBoneConstraint = {
        axes: inline?.axes ?? mapped?.axes,
        limits: { ...(mapped?.limits ?? {}), ...(inline?.limits ?? {}) },
    };
    const axes = new Set<IkAxis>(
        merged.axes && merged.axes.length > 0 ? merged.axes : ["x", "y", "z"],
    );
    const limits: Partial<Record<IkAxis, [number, number]>> = {};
    for (const axis of ["x", "y", "z"] as IkAxis[]) {
        const lim = merged.limits?.[axis];
        if (lim !== undefined) {
            limits[axis] = [Math.min(lim[0], lim[1]), Math.max(lim[0], lim[1])];
        }
    }
    return { axes, limits };
}

function isSingleAxisHinge(constraint: NormalizedConstraint): IkAxis | null {
    if (constraint.axes.size !== 1) {
        return null;
    }
    return [...constraint.axes][0];
}

function hasConstraints(constraint: NormalizedConstraint) {
    return (
        constraint.axes.size < 3 || Object.keys(constraint.limits).length > 0
    );
}

function parseGeoGeometry(geoJson: any, geometryId?: string) {
    const geometries = geoJson?.["minecraft:geometry"];
    if (!Array.isArray(geometries) || geometries.length === 0) {
        throw new Error("Geometry file has no minecraft:geometry entries.");
    }
    if (!geometryId) {
        return geometries[0];
    }
    const found = geometries.find((g: any) => {
        const id = g?.description?.identifier;
        return id === geometryId || id === `geometry.${geometryId}`;
    });
    if (!found) {
        throw new Error(`Geometry "${geometryId}" not found in .geo.json.`);
    }
    return found;
}

function extractLocatorPos(
    loc: Vec3 | { offset?: Vec3 } | undefined,
): Vec3 | null {
    if (Array.isArray(loc) && loc.length === 3) {
        return [loc[0], loc[1], loc[2]];
    }
    if (
        loc &&
        typeof loc === "object" &&
        !Array.isArray(loc) &&
        Array.isArray(loc.offset)
    ) {
        return [loc.offset[0], loc.offset[1], loc.offset[2]];
    }
    return null;
}

/** Returns ancestor bones ordered from model root down to `boneName`. */
export function computeAncestorPath(
    boneName: string | undefined,
    boneMap: Map<string, GeoBone>,
): GeoBone[] {
    const path: GeoBone[] = [];
    const visited = new Set<string>();
    let currentName = boneName;
    while (currentName) {
        if (visited.has(currentName)) {
            throw new Error(
                `Cycle detected in bone parents at "${currentName}".`,
            );
        }
        visited.add(currentName);
        const bone = boneMap.get(currentName);
        if (!bone) {
            break;
        }
        path.push(bone);
        currentName = bone.parent;
    }
    path.reverse();
    return path;
}

/** Splits ancestor paths at their lowest common ancestor into `upBones` and `downBones`. */
export function findLowestCommonAncestor(
    chainAncestors: GeoBone[],
    markerAncestors: GeoBone[],
) {
    let lcaLen = 0;
    const maxLen = Math.min(chainAncestors.length, markerAncestors.length);
    while (
        lcaLen < maxLen &&
        chainAncestors[lcaLen].name === markerAncestors[lcaLen].name
    ) {
        lcaLen++;
    }
    return {
        upBones: markerAncestors.slice(lcaLen).reverse(),
        downBones: chainAncestors.slice(lcaLen),
    };
}

function applyRestChainSpace(
    point: Vec3,
    upBones: GeoBone[],
    downBones: GeoBone[],
): Vec3 {
    let q: Vec3 = [point[0], point[1], point[2]];
    for (const bone of upBones) {
        const p = bone.pivot ?? [0, 0, 0];
        const b = bone.rotation ?? [0, 0, 0];
        if (b[0] !== 0 || b[1] !== 0 || b[2] !== 0) {
            q = add3(p, mulMatVec(mcEulerToMat3(b[0], b[1], b[2]), sub3(q, p)));
        }
    }
    for (const bone of downBones) {
        const p = bone.pivot ?? [0, 0, 0];
        const b = bone.rotation ?? [0, 0, 0];
        if (b[0] !== 0 || b[1] !== 0 || b[2] !== 0) {
            q = add3(
                p,
                mulMatVec(
                    transposeMat3(mcEulerToMat3(b[0], b[1], b[2])),
                    sub3(q, p),
                ),
            );
        }
    }
    return q;
}

class MolangBuilder {
    private stmts: string[] = [];

    assign(target: string, expr: string) {
        this.stmts.push(`${target}=${expr};`);
    }

    raw(stmt: string) {
        const trimmed = stmt.trim();
        if (trimmed) {
            this.stmts.push(trimmed.endsWith(";") ? trimmed : `${trimmed};`);
        }
    }

    normalizeVec(
        ox: string,
        oy: string,
        oz: string,
        vx: string,
        vy: string,
        vz: string,
        fallback: Vec3,
        lenVar = "t.ik_vlen",
    ) {
        this.assign(
            lenVar,
            `math.sqrt((${vx})*(${vx})+(${vy})*(${vy})+(${vz})*(${vz}))`,
        );
        this.raw(
            `${lenVar}>0.0001?{${ox}=(${vx})/${lenVar};${oy}=(${vy})/${lenVar};${oz}=(${vz})/${lenVar};}:{${ox}=${fmtNum(fallback[0])};${oy}=${fmtNum(fallback[1])};${oz}=${fmtNum(fallback[2])};};`,
        );
    }

    buildOrthonormalFromChordAndPole(
        e1Prefix: string,
        e2Prefix: string,
        e3Prefix: string,
        poleVecX: string,
        poleVecY: string,
        poleVecZ: string,
        poleAngleDeg: number,
    ) {
        const e1x = `${e1Prefix}x`;
        const e1y = `${e1Prefix}y`;
        const e1z = `${e1Prefix}z`;
        const e2x = `${e2Prefix}x`;
        const e2y = `${e2Prefix}y`;
        const e2z = `${e2Prefix}z`;
        const e3x = `${e3Prefix}x`;
        const e3y = `${e3Prefix}y`;
        const e3z = `${e3Prefix}z`;

        // Project pole vector perpendicular to e1.
        this.assign(
            "t.ik_pdot",
            `(${poleVecX})*${e1x}+(${poleVecY})*${e1y}+(${poleVecZ})*${e1z}`,
        );
        this.assign("t.ik_pxp", `(${poleVecX})-t.ik_pdot*${e1x}`);
        this.assign("t.ik_pyp", `(${poleVecY})-t.ik_pdot*${e1y}`);
        this.assign("t.ik_pzp", `(${poleVecZ})-t.ik_pdot*${e1z}`);
        this.assign(
            "t.ik_plen",
            "math.sqrt(t.ik_pxp*t.ik_pxp+t.ik_pyp*t.ik_pyp+t.ik_pzp*t.ik_pzp)",
        );
        // Guaranteed non-zero orthogonal fallback when pole aligns with chord.
        this.raw(
            `t.ik_plen>0.0001?{${e2x}=t.ik_pxp/t.ik_plen;${e2y}=t.ik_pyp/t.ik_plen;${e2z}=t.ik_pzp/t.ik_plen;}:{math.abs(${e1x})<0.9?{t.ik_fx=0;t.ik_fy=${e1z};t.ik_fz=-${e1y};}:{t.ik_fx=${e1y};t.ik_fy=-${e1x};t.ik_fz=0;};t.ik_flen=math.sqrt(t.ik_fx*t.ik_fx+t.ik_fy*t.ik_fy+t.ik_fz*t.ik_fz);${e2x}=t.ik_fx/t.ik_flen;${e2y}=t.ik_fy/t.ik_flen;${e2z}=t.ik_fz/t.ik_flen;};`,
        );

        // e3 = e1 x e2.
        this.assign(e3x, `${e1y}*${e2z}-${e1z}*${e2y}`);
        this.assign(e3y, `${e1z}*${e2x}-${e1x}*${e2z}`);
        this.assign(e3z, `${e1x}*${e2y}-${e1y}*${e2x}`);

        if (Math.abs(poleAngleDeg) > 0.0001) {
            const c = fmtNum(Math.cos(degToRad(poleAngleDeg)));
            const s = fmtNum(Math.sin(degToRad(poleAngleDeg)));
            this.assign("t.ik_r2x", `${c}*${e2x}+${s}*${e3x}`);
            this.assign("t.ik_r2y", `${c}*${e2y}+${s}*${e3y}`);
            this.assign("t.ik_r2z", `${c}*${e2z}+${s}*${e3z}`);
            this.assign("t.ik_r3x", `${c}*${e3x}-${s}*${e2x}`);
            this.assign("t.ik_r3y", `${c}*${e3y}-${s}*${e2y}`);
            this.assign("t.ik_r3z", `${c}*${e3z}-${s}*${e2z}`);
            this.assign(e2x, "t.ik_r2x");
            this.assign(e2y, "t.ik_r2y");
            this.assign(e2z, "t.ik_r2z");
            this.assign(e3x, "t.ik_r3x");
            this.assign(e3y, "t.ik_r3y");
            this.assign(e3z, "t.ik_r3z");
        }
    }

    /** Multiplies basis matrix A = [a1, a2, a3] by F^T into t.ik_m00..t.ik_m22. */
    mulBasisByTransposeConst(
        a1x: string,
        a1y: string,
        a1z: string,
        a2x: string,
        a2y: string,
        a2z: string,
        a3x: string,
        a3y: string,
        a3z: string,
        f1: Vec3,
        f2: Vec3,
        f3: Vec3,
    ) {
        const cols = [
            [a1x, a1y, a1z],
            [a2x, a2y, a2z],
            [a3x, a3y, a3z],
        ];
        const basis = [f1, f2, f3];
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                const terms: string[] = [];
                for (let k = 0; k < 3; k++) {
                    const fVal = basis[k][c];
                    if (Math.abs(fVal) > 0.000001) {
                        terms.push(`(${cols[k][r]})*${fmtNum(fVal)}`);
                    }
                }
                this.assign(
                    `t.ik_m${r}${c}`,
                    terms.length > 0 ? terms.join("+") : "0",
                );
            }
        }
    }

    /** Extracts Bedrock ZYX Euler angles (degrees) from t.ik_m00..t.ik_m22. */
    extractEulerFromM(rxOut: string, ryOut: string, rzOut: string) {
        this.assign(ryOut, "math.asin(math.clamp(-t.ik_m20,-1,1))");
        this.assign("t.ik_cy", `math.cos(${ryOut})`);
        this.raw(
            `math.abs(t.ik_cy)>0.001?{${rxOut}=math.atan2(-t.ik_m21,t.ik_m22);${rzOut}=math.atan2(-t.ik_m10,t.ik_m00);}:{${rxOut}=math.atan2(t.ik_m12,t.ik_m11);${rzOut}=0;};`,
        );
    }

    /** Builds M_mc(rx, ry, rz) into prefix `mPrefix` (e.g. `t.ik_w_` -> `t.ik_w_00..22`). */
    buildMcMatFromEuler(mPrefix: string, rx: string, ry: string, rz: string) {
        this.assign("t.ik_cx", `math.cos(${rx})`);
        this.assign("t.ik_sx", `math.sin(${rx})`);
        this.assign("t.ik_cy", `math.cos(${ry})`);
        this.assign("t.ik_sy", `math.sin(${ry})`);
        this.assign("t.ik_cz", `math.cos(${rz})`);
        this.assign("t.ik_sz", `math.sin(${rz})`);
        this.assign(`${mPrefix}00`, "t.ik_cz*t.ik_cy");
        this.assign(`${mPrefix}01`, "-t.ik_cz*t.ik_sy*t.ik_sx+t.ik_sz*t.ik_cx");
        this.assign(`${mPrefix}02`, "t.ik_cz*t.ik_sy*t.ik_cx+t.ik_sz*t.ik_sx");
        this.assign(`${mPrefix}10`, "-t.ik_sz*t.ik_cy");
        this.assign(`${mPrefix}11`, "t.ik_sz*t.ik_sy*t.ik_sx+t.ik_cz*t.ik_cx");
        this.assign(`${mPrefix}12`, "-t.ik_sz*t.ik_sy*t.ik_cx+t.ik_cz*t.ik_sx");
        this.assign(`${mPrefix}20`, "-t.ik_sy");
        this.assign(`${mPrefix}21`, "-t.ik_cy*t.ik_sx");
        this.assign(`${mPrefix}22`, "t.ik_cy*t.ik_cx");
    }

    applyConstraintAndBindOffset(
        rxVar: string,
        ryVar: string,
        rzVar: string,
        constraint: NormalizedConstraint,
        bindRot: Vec3,
    ) {
        const axisMap: Array<[IkAxis, string, number]> = [
            ["x", rxVar, bindRot[0]],
            ["y", ryVar, bindRot[1]],
            ["z", rzVar, bindRot[2]],
        ];
        for (const [axis, vName, bindDeg] of axisMap) {
            if (!constraint.axes.has(axis)) {
                this.assign(vName, fmtNum(-bindDeg));
                continue;
            }
            const lim = constraint.limits[axis];
            if (lim) {
                this.assign(
                    vName,
                    `math.clamp(${vName},${fmtNum(lim[0])},${fmtNum(lim[1])})`,
                );
            }
            if (Math.abs(bindDeg) > 0.000001) {
                this.assign(vName, `${vName}-${fmtNum(bindDeg)}`);
            }
        }
    }

    toString() {
        return this.stmts.join("");
    }
}

function emitAncestorTransformMolang(
    mb: MolangBuilder,
    inPrefix: string,
    outPrefix: string,
    upBones: GeoBone[],
    downBones: GeoBone[],
    ancestorStemMap: Map<string, string>,
) {
    mb.assign("t.ik_ax", `${inPrefix}x`);
    mb.assign("t.ik_ay", `${inPrefix}y`);
    mb.assign("t.ik_az", `${inPrefix}z`);

    for (const bone of upBones) {
        const stem = ancestorStemMap.get(bone.name)!;
        const p = bone.pivot ?? [0, 0, 0];
        mb.buildMcMatFromEuler(
            "t.ik_am_",
            `${stem}rx`,
            `${stem}ry`,
            `${stem}rz`,
        );
        mb.assign("t.ik_qx", `t.ik_ax-${fmtNum(p[0])}`);
        mb.assign("t.ik_qy", `t.ik_ay-${fmtNum(p[1])}`);
        mb.assign("t.ik_qz", `t.ik_az-${fmtNum(p[2])}`);
        mb.assign(
            "t.ik_ax",
            `${fmtNum(p[0])}+${stem}tx+t.ik_am_00*t.ik_qx+t.ik_am_01*t.ik_qy+t.ik_am_02*t.ik_qz`,
        );
        mb.assign(
            "t.ik_ay",
            `${fmtNum(p[1])}+${stem}ty+t.ik_am_10*t.ik_qx+t.ik_am_11*t.ik_qy+t.ik_am_12*t.ik_qz`,
        );
        mb.assign(
            "t.ik_az",
            `${fmtNum(p[2])}+${stem}tz+t.ik_am_20*t.ik_qx+t.ik_am_21*t.ik_qy+t.ik_am_22*t.ik_qz`,
        );
    }

    for (const bone of downBones) {
        const stem = ancestorStemMap.get(bone.name)!;
        const p = bone.pivot ?? [0, 0, 0];
        mb.buildMcMatFromEuler(
            "t.ik_am_",
            `${stem}rx`,
            `${stem}ry`,
            `${stem}rz`,
        );
        mb.assign("t.ik_qx", `t.ik_ax-${fmtNum(p[0])}-${stem}tx`);
        mb.assign("t.ik_qy", `t.ik_ay-${fmtNum(p[1])}-${stem}ty`);
        mb.assign("t.ik_qz", `t.ik_az-${fmtNum(p[2])}-${stem}tz`);
        mb.assign(
            "t.ik_ax",
            `${fmtNum(p[0])}+t.ik_am_00*t.ik_qx+t.ik_am_10*t.ik_qy+t.ik_am_20*t.ik_qz`,
        );
        mb.assign(
            "t.ik_ay",
            `${fmtNum(p[1])}+t.ik_am_01*t.ik_qx+t.ik_am_11*t.ik_qy+t.ik_am_21*t.ik_qz`,
        );
        mb.assign(
            "t.ik_az",
            `${fmtNum(p[2])}+t.ik_am_02*t.ik_qx+t.ik_am_12*t.ik_qy+t.ik_am_22*t.ik_qz`,
        );
    }

    mb.assign(`${outPrefix}x`, "t.ik_ax");
    mb.assign(`${outPrefix}y`, "t.ik_ay");
    mb.assign(`${outPrefix}z`, "t.ik_az");
}

function buildRestFrame(
    u: Vec3,
    poleDirHint: Vec3 | null,
    poleAngleDeg = 0,
): [Vec3, Vec3, Vec3] {
    const f1 = norm3(u);
    let f2: Vec3;
    if (poleDirHint) {
        const proj = sub3(poleDirHint, scale3(f1, dot3(poleDirHint, f1)));
        f2 = len3(proj) > 1e-4 ? norm3(proj) : defaultPerp(f1);
    } else {
        f2 = defaultPerp(f1);
    }
    if (Math.abs(poleAngleDeg) > 0.0001) {
        f2 = rotateAroundAxis(f2, f1, -poleAngleDeg);
    }
    const f3 = norm3(cross3(f1, f2));
    return [f1, f2, f3];
}

function buildAnalytic2BoneMolang(
    prefix: string,
    bones: ResolvedBone[],
    targetVarPrefix: string,
    poleVarPrefix: string | null,
    poleRest: Vec3 | null,
    poleAngleDeg: number,
) {
    const b0 = bones[0];
    const b1 = bones[1];
    const p0 = b0.pivot;
    const u0 = b0.segmentVec;
    const u1 = b1.segmentVec;
    const L0 = b0.segmentLength;
    const L1 = b1.segmentLength;
    const mb = new MolangBuilder();

    const tx = `${targetVarPrefix}tx`;
    const ty = `${targetVarPrefix}ty`;
    const tz = `${targetVarPrefix}tz`;

    // Target delta and distance from chain root.
    mb.assign("t.ik_dx", `${tx}-${fmtNum(p0[0])}`);
    mb.assign("t.ik_dy", `${ty}-${fmtNum(p0[1])}`);
    mb.assign("t.ik_dz", `${tz}-${fmtNum(p0[2])}`);
    mb.assign(
        "t.ik_dist",
        "math.sqrt(t.ik_dx*t.ik_dx+t.ik_dy*t.ik_dy+t.ik_dz*t.ik_dz)",
    );
    const u0Unit = norm3(u0);
    mb.raw(
        `t.ik_dist>0.0001?{t.ik_e1x=t.ik_dx/t.ik_dist;t.ik_e1y=t.ik_dy/t.ik_dist;t.ik_e1z=t.ik_dz/t.ik_dist;}:{t.ik_e1x=${fmtNum(u0Unit[0])};t.ik_e1y=${fmtNum(u0Unit[1])};t.ik_e1z=${fmtNum(u0Unit[2])};};`,
    );

    const restPoleDir = poleRest ? sub3(poleRest, p0) : defaultPerp(u0Unit);
    const poleVecX = poleVarPrefix
        ? `${poleVarPrefix}px-${fmtNum(p0[0])}`
        : fmtNum(restPoleDir[0]);
    const poleVecY = poleVarPrefix
        ? `${poleVarPrefix}py-${fmtNum(p0[1])}`
        : fmtNum(restPoleDir[1]);
    const poleVecZ = poleVarPrefix
        ? `${poleVarPrefix}pz-${fmtNum(p0[2])}`
        : fmtNum(restPoleDir[2]);

    mb.buildOrthonormalFromChordAndPole(
        "t.ik_e1",
        "t.ik_e2",
        "t.ik_e3",
        poleVecX,
        poleVecY,
        poleVecZ,
        poleAngleDeg,
    );

    const hingeAxis = isSingleAxisHinge(b1.constraint);
    if (hingeAxis) {
        // Exact analytical 2-bone solver with a 1-DOF elbow hinge (handles arbitrary rest offsets).
        const lim = b1.constraint.limits[hingeAxis] ?? [-179.9, 179.9];
        const gen = axisGenerator(hingeAxis);

        let bendSign = -1;
        if (lim[1] <= 0 && lim[0] < 0) {
            bendSign = -1;
        } else if (lim[0] >= 0 && lim[1] > 0) {
            bendSign = 1;
        } else {
            const tipMotionPos = cross3(gen, u1);
            bendSign = dot3(tipMotionPos, restPoleDir) <= 0 ? 1 : -1;
        }

        const kHinge = scale3(gen, bendSign);
        const minBeta = Math.max(0.001, bendSign > 0 ? lim[0] : -lim[1]);
        const maxBeta = Math.min(179.9, bendSign > 0 ? lim[1] : -lim[0]);

        const u1Par = scale3(kHinge, dot3(u1, kHinge));
        const u1Perp = sub3(u1, u1Par);
        const kCrossU1 = cross3(kHinge, u1Perp);
        const A = dot3(u0, u1Perp);
        const B = dot3(u0, kCrossU1);
        const R = Math.hypot(A, B);
        const phi = (Math.atan2(B, A) * 180) / Math.PI;
        const parTerm = dot3(u0, kHinge) * dot3(u1, kHinge);

        let dMin = Infinity;
        let dMax = -Infinity;
        for (let i = 0; i <= 180; i++) {
            const beta = minBeta + ((maxBeta - minBeta) * i) / 180;
            const d = len3(add3(u0, rotateAroundAxis(u1, kHinge, beta)));
            if (d < dMin) dMin = d;
            if (d > dMax) dMax = d;
        }
        dMin = Math.max(dMin, 0.001);
        dMax = Math.max(dMax, dMin + 0.001);

        const midBeta = 0.5 * (minBeta + maxBeta);
        const midC = R * Math.cos(degToRad(midBeta - phi));
        const plusBranch =
            phi +
            (Math.acos(Math.max(-1, Math.min(1, midC / Math.max(R, 1e-6)))) *
                180) /
                Math.PI;
        const usePlusBranch = Math.abs(plusBranch - midBeta) < 1;

        mb.assign(
            "t.ik_dc",
            `math.clamp(t.ik_dist,${fmtNum(dMin)},${fmtNum(dMax)})`,
        );
        const constOffset = L0 * L0 + L1 * L1 + 2 * parTerm;
        mb.assign(
            "t.ik_cval",
            `math.clamp((t.ik_dc*t.ik_dc-${fmtNum(constOffset)})/${fmtNum(2 * Math.max(R, 1e-6))},-1,1)`,
        );
        const betaExpr = usePlusBranch
            ? `${fmtNum(phi)}+math.acos(t.ik_cval)`
            : `${fmtNum(phi)}-math.acos(t.ik_cval)`;
        mb.assign(
            "t.ik_beta",
            `math.clamp(${betaExpr},${fmtNum(minBeta)},${fmtNum(maxBeta)})`,
        );
        mb.assign("t.ik_cb", "math.cos(t.ik_beta)");
        mb.assign("t.ik_sb", "math.sin(t.ik_beta)");

        const uxPar = add3(u0, u1Par);
        mb.assign(
            "t.ik_qx",
            `${fmtNum(uxPar[0])}+t.ik_cb*${fmtNum(u1Perp[0])}+t.ik_sb*${fmtNum(kCrossU1[0])}`,
        );
        mb.assign(
            "t.ik_qy",
            `${fmtNum(uxPar[1])}+t.ik_cb*${fmtNum(u1Perp[1])}+t.ik_sb*${fmtNum(kCrossU1[1])}`,
        );
        mb.assign(
            "t.ik_qz",
            `${fmtNum(uxPar[2])}+t.ik_cb*${fmtNum(u1Perp[2])}+t.ik_sb*${fmtNum(kCrossU1[2])}`,
        );
        mb.normalizeVec(
            "t.ik_f1x",
            "t.ik_f1y",
            "t.ik_f1z",
            "t.ik_qx",
            "t.ik_qy",
            "t.ik_qz",
            u0Unit,
            "t.ik_qlen",
        );

        mb.assign(
            "t.ik_kdot",
            `${fmtNum(kHinge[0])}*t.ik_f1x+${fmtNum(kHinge[1])}*t.ik_f1y+${fmtNum(kHinge[2])}*t.ik_f1z`,
        );
        const kPerpFallback = cross3(kHinge, u0Unit);
        mb.normalizeVec(
            "t.ik_f3x",
            "t.ik_f3y",
            "t.ik_f3z",
            `-${fmtNum(kHinge[0])}+t.ik_kdot*t.ik_f1x`,
            `-${fmtNum(kHinge[1])}+t.ik_kdot*t.ik_f1y`,
            `-${fmtNum(kHinge[2])}+t.ik_kdot*t.ik_f1z`,
            scale3(kPerpFallback, -1),
            "t.ik_f3len",
        );
        mb.assign("t.ik_f2x", "t.ik_f3y*t.ik_f1z-t.ik_f3z*t.ik_f1y");
        mb.assign("t.ik_f2y", "t.ik_f3z*t.ik_f1x-t.ik_f3x*t.ik_f1z");
        mb.assign("t.ik_f2z", "t.ik_f3x*t.ik_f1y-t.ik_f3y*t.ik_f1x");

        const eCols = [
            ["t.ik_e1x", "t.ik_e1y", "t.ik_e1z"],
            ["t.ik_e2x", "t.ik_e2y", "t.ik_e2z"],
            ["t.ik_e3x", "t.ik_e3y", "t.ik_e3z"],
        ];
        const fCols = [
            ["t.ik_f1x", "t.ik_f1y", "t.ik_f1z"],
            ["t.ik_f2x", "t.ik_f2y", "t.ik_f2z"],
            ["t.ik_f3x", "t.ik_f3y", "t.ik_f3z"],
        ];
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                mb.assign(
                    `t.ik_m${r}${c}`,
                    `${eCols[0][r]}*${fCols[0][c]}+${eCols[1][r]}*${fCols[1][c]}+${eCols[2][r]}*${fCols[2][c]}`,
                );
            }
        }
        mb.extractEulerFromM(
            `${prefix}b0_rx`,
            `${prefix}b0_ry`,
            `${prefix}b0_rz`,
        );
        mb.applyConstraintAndBindOffset(
            `${prefix}b0_rx`,
            `${prefix}b0_ry`,
            `${prefix}b0_rz`,
            b0.constraint,
            b0.bindRotation,
        );

        mb.assign(`${prefix}b1_rx`, "0");
        mb.assign(`${prefix}b1_ry`, "0");
        mb.assign(`${prefix}b1_rz`, "0");
        mb.assign(
            `${prefix}b1_r${hingeAxis}`,
            bendSign > 0 ? "t.ik_beta" : "-t.ik_beta",
        );
        mb.applyConstraintAndBindOffset(
            `${prefix}b1_rx`,
            `${prefix}b1_ry`,
            `${prefix}b1_rz`,
            b1.constraint,
            b1.bindRotation,
        );
        return mb.toString();
    }

    // Unconstrained (or multi-axis) 2-bone analytical IK.
    const dMin = Math.abs(L0 - L1) + 0.001;
    const dMax = L0 + L1 - 0.001;
    mb.assign(
        "t.ik_dc",
        `math.clamp(t.ik_dist,${fmtNum(dMin)},${fmtNum(dMax)})`,
    );
    mb.assign(
        "t.ik_ca",
        `math.clamp((${fmtNum(L0 * L0)}+t.ik_dc*t.ik_dc-${fmtNum(L1 * L1)})/${fmtNum(2 * L0)}/t.ik_dc,-1,1)`,
    );
    mb.assign("t.ik_sa", "math.sqrt(math.max(0,1-t.ik_ca*t.ik_ca))");

    mb.assign("t.ik_a1x", "t.ik_ca*t.ik_e1x+t.ik_sa*t.ik_e2x");
    mb.assign("t.ik_a1y", "t.ik_ca*t.ik_e1y+t.ik_sa*t.ik_e2y");
    mb.assign("t.ik_a1z", "t.ik_ca*t.ik_e1z+t.ik_sa*t.ik_e2z");
    mb.assign("t.ik_a2x", "-t.ik_sa*t.ik_e1x+t.ik_ca*t.ik_e2x");
    mb.assign("t.ik_a2y", "-t.ik_sa*t.ik_e1y+t.ik_ca*t.ik_e2y");
    mb.assign("t.ik_a2z", "-t.ik_sa*t.ik_e1z+t.ik_ca*t.ik_e2z");

    const f0 = buildRestFrame(u0, restPoleDir, poleAngleDeg);
    mb.mulBasisByTransposeConst(
        "t.ik_a1x",
        "t.ik_a1y",
        "t.ik_a1z",
        "t.ik_a2x",
        "t.ik_a2y",
        "t.ik_a2z",
        "t.ik_e3x",
        "t.ik_e3y",
        "t.ik_e3z",
        f0[0],
        f0[1],
        f0[2],
    );
    mb.extractEulerFromM(`${prefix}b0_rx`, `${prefix}b0_ry`, `${prefix}b0_rz`);
    mb.applyConstraintAndBindOffset(
        `${prefix}b0_rx`,
        `${prefix}b0_ry`,
        `${prefix}b0_rz`,
        b0.constraint,
        b0.bindRotation,
    );

    const w0Rx =
        Math.abs(b0.bindRotation[0]) > 0.000001
            ? `${prefix}b0_rx+${fmtNum(b0.bindRotation[0])}`
            : `${prefix}b0_rx`;
    const w0Ry =
        Math.abs(b0.bindRotation[1]) > 0.000001
            ? `${prefix}b0_ry+${fmtNum(b0.bindRotation[1])}`
            : `${prefix}b0_ry`;
    const w0Rz =
        Math.abs(b0.bindRotation[2]) > 0.000001
            ? `${prefix}b0_rz+${fmtNum(b0.bindRotation[2])}`
            : `${prefix}b0_rz`;
    mb.buildMcMatFromEuler("t.ik_w_", w0Rx, w0Ry, w0Rz);

    mb.assign(
        "t.ik_j1x",
        `t.ik_w_00*${fmtNum(u0[0])}+t.ik_w_01*${fmtNum(u0[1])}+t.ik_w_02*${fmtNum(u0[2])}`,
    );
    mb.assign(
        "t.ik_j1y",
        `t.ik_w_10*${fmtNum(u0[0])}+t.ik_w_11*${fmtNum(u0[1])}+t.ik_w_12*${fmtNum(u0[2])}`,
    );
    mb.assign(
        "t.ik_j1z",
        `t.ik_w_20*${fmtNum(u0[0])}+t.ik_w_21*${fmtNum(u0[1])}+t.ik_w_22*${fmtNum(u0[2])}`,
    );
    mb.normalizeVec(
        "t.ik_d1x",
        "t.ik_d1y",
        "t.ik_d1z",
        "t.ik_dc*t.ik_e1x-t.ik_j1x",
        "t.ik_dc*t.ik_e1y-t.ik_j1y",
        "t.ik_dc*t.ik_e1z-t.ik_j1z",
        norm3(u1),
        "t.ik_d1len",
    );

    mb.assign(
        "t.ik_ldx",
        "t.ik_w_00*t.ik_d1x+t.ik_w_10*t.ik_d1y+t.ik_w_20*t.ik_d1z",
    );
    mb.assign(
        "t.ik_ldy",
        "t.ik_w_01*t.ik_d1x+t.ik_w_11*t.ik_d1y+t.ik_w_21*t.ik_d1z",
    );
    mb.assign(
        "t.ik_ldz",
        "t.ik_w_02*t.ik_d1x+t.ik_w_12*t.ik_d1y+t.ik_w_22*t.ik_d1z",
    );
    mb.assign(
        "t.ik_le3x",
        "t.ik_w_00*t.ik_e3x+t.ik_w_10*t.ik_e3y+t.ik_w_20*t.ik_e3z",
    );
    mb.assign(
        "t.ik_le3y",
        "t.ik_w_01*t.ik_e3x+t.ik_w_11*t.ik_e3y+t.ik_w_21*t.ik_e3z",
    );
    mb.assign(
        "t.ik_le3z",
        "t.ik_w_02*t.ik_e3x+t.ik_w_12*t.ik_e3y+t.ik_w_22*t.ik_e3z",
    );
    mb.assign(
        "t.ik_edot",
        "t.ik_le3x*t.ik_ldx+t.ik_le3y*t.ik_ldy+t.ik_le3z*t.ik_ldz",
    );
    mb.normalizeVec(
        "t.ik_b3x",
        "t.ik_b3y",
        "t.ik_b3z",
        "t.ik_le3x-t.ik_edot*t.ik_ldx",
        "t.ik_le3y-t.ik_edot*t.ik_ldy",
        "t.ik_le3z-t.ik_edot*t.ik_ldz",
        defaultPerp(u1),
        "t.ik_b3len",
    );
    mb.assign("t.ik_b2x", "t.ik_b3y*t.ik_ldz-t.ik_b3z*t.ik_ldy");
    mb.assign("t.ik_b2y", "t.ik_b3z*t.ik_ldx-t.ik_b3x*t.ik_ldz");
    mb.assign("t.ik_b2z", "t.ik_b3x*t.ik_ldy-t.ik_b3y*t.ik_ldx");

    const f1 = buildRestFrame(u1, restPoleDir, poleAngleDeg);
    mb.mulBasisByTransposeConst(
        "t.ik_ldx",
        "t.ik_ldy",
        "t.ik_ldz",
        "t.ik_b2x",
        "t.ik_b2y",
        "t.ik_b2z",
        "t.ik_b3x",
        "t.ik_b3y",
        "t.ik_b3z",
        f1[0],
        f1[1],
        f1[2],
    );
    mb.extractEulerFromM(`${prefix}b1_rx`, `${prefix}b1_ry`, `${prefix}b1_rz`);
    mb.applyConstraintAndBindOffset(
        `${prefix}b1_rx`,
        `${prefix}b1_ry`,
        `${prefix}b1_rz`,
        b1.constraint,
        b1.bindRotation,
    );
    return mb.toString();
}

function buildFabrikMolang(
    prefix: string,
    bones: ResolvedBone[],
    targetVarPrefix: string,
    poleVarPrefix: string | null,
    poleRest: Vec3 | null,
    poleAngleDeg: number,
    iterations: number,
) {
    const n = bones.length;
    const p0 = bones[0].pivot;
    const u0Unit = norm3(bones[0].segmentVec);
    const totalLength = bones.reduce((sum, b) => sum + b.segmentLength, 0);
    const mb = new MolangBuilder();

    const tx = `${targetVarPrefix}tx`;
    const ty = `${targetVarPrefix}ty`;
    const tz = `${targetVarPrefix}tz`;

    mb.assign("t.ik_dx", `${tx}-${fmtNum(p0[0])}`);
    mb.assign("t.ik_dy", `${ty}-${fmtNum(p0[1])}`);
    mb.assign("t.ik_dz", `${tz}-${fmtNum(p0[2])}`);
    mb.assign(
        "t.ik_dist",
        "math.sqrt(t.ik_dx*t.ik_dx+t.ik_dy*t.ik_dy+t.ik_dz*t.ik_dz)",
    );
    mb.raw(
        `t.ik_dist>0.0001?{t.ik_e1x=t.ik_dx/t.ik_dist;t.ik_e1y=t.ik_dy/t.ik_dist;t.ik_e1z=t.ik_dz/t.ik_dist;}:{t.ik_e1x=${fmtNum(u0Unit[0])};t.ik_e1y=${fmtNum(u0Unit[1])};t.ik_e1z=${fmtNum(u0Unit[2])};};`,
    );

    const restPoleDir = poleRest ? sub3(poleRest, p0) : defaultPerp(u0Unit);
    const poleVecX = poleVarPrefix
        ? `${poleVarPrefix}px-${fmtNum(p0[0])}`
        : fmtNum(restPoleDir[0]);
    const poleVecY = poleVarPrefix
        ? `${poleVarPrefix}py-${fmtNum(p0[1])}`
        : fmtNum(restPoleDir[1]);
    const poleVecZ = poleVarPrefix
        ? `${poleVarPrefix}pz-${fmtNum(p0[2])}`
        : fmtNum(restPoleDir[2]);

    mb.buildOrthonormalFromChordAndPole(
        "t.ik_e1",
        "t.ik_e2",
        "t.ik_e3",
        poleVecX,
        poleVecY,
        poleVecZ,
        poleAngleDeg,
    );

    mb.assign("t.ik_j0x", fmtNum(p0[0]));
    mb.assign("t.ik_j0y", fmtNum(p0[1]));
    mb.assign("t.ik_j0z", fmtNum(p0[2]));

    const stretchParts: string[] = [];
    for (let i = 0; i < n; i++) {
        const L = fmtNum(bones[i].segmentLength);
        stretchParts.push(
            `t.ik_j${i + 1}x=t.ik_j${i}x+${L}*t.ik_e1x;t.ik_j${i + 1}y=t.ik_j${i}y+${L}*t.ik_e1y;t.ik_j${i + 1}z=t.ik_j${i}z+${L}*t.ik_e1z;`,
        );
    }

    const reachParts: string[] = [];
    let cumLen = 0;
    for (let i = 1; i <= n; i++) {
        cumLen += bones[i - 1].segmentLength;
        const frac = cumLen / totalLength;
        const arc = Math.sin(Math.PI * frac) * totalLength * 0.25;
        reachParts.push(
            `t.ik_j${i}x=${fmtNum(p0[0])}+${fmtNum(frac)}*t.ik_dx+${fmtNum(arc)}*t.ik_e2x;` +
                `t.ik_j${i}y=${fmtNum(p0[1])}+${fmtNum(frac)}*t.ik_dy+${fmtNum(arc)}*t.ik_e2y;` +
                `t.ik_j${i}z=${fmtNum(p0[2])}+${fmtNum(frac)}*t.ik_dz+${fmtNum(arc)}*t.ik_e2z;`,
        );
    }

    const loopBody: string[] = [];
    loopBody.push(`t.ik_j${n}x=${tx};t.ik_j${n}y=${ty};t.ik_j${n}z=${tz};`);
    for (let i = n - 1; i >= 0; i--) {
        const L = fmtNum(bones[i].segmentLength);
        const f = norm3(bones[i].segmentVec);
        loopBody.push(
            `t.ik_vx=t.ik_j${i}x-t.ik_j${i + 1}x;t.ik_vy=t.ik_j${i}y-t.ik_j${i + 1}y;t.ik_vz=t.ik_j${i}z-t.ik_j${i + 1}z;` +
                `t.ik_vl=math.sqrt(t.ik_vx*t.ik_vx+t.ik_vy*t.ik_vy+t.ik_vz*t.ik_vz);` +
                `t.ik_vl>0.0001?{t.ik_vx=t.ik_vx/t.ik_vl;t.ik_vy=t.ik_vy/t.ik_vl;t.ik_vz=t.ik_vz/t.ik_vl;}:{t.ik_vx=${fmtNum(-f[0])};t.ik_vy=${fmtNum(-f[1])};t.ik_vz=${fmtNum(-f[2])};};` +
                `t.ik_j${i}x=t.ik_j${i + 1}x+${L}*t.ik_vx;t.ik_j${i}y=t.ik_j${i + 1}y+${L}*t.ik_vy;t.ik_j${i}z=t.ik_j${i + 1}z+${L}*t.ik_vz;`,
        );
    }
    loopBody.push(
        `t.ik_j0x=${fmtNum(p0[0])};t.ik_j0y=${fmtNum(p0[1])};t.ik_j0z=${fmtNum(p0[2])};`,
    );
    for (let i = 0; i < n; i++) {
        const L = fmtNum(bones[i].segmentLength);
        const f = norm3(bones[i].segmentVec);
        loopBody.push(
            `t.ik_vx=t.ik_j${i + 1}x-t.ik_j${i}x;t.ik_vy=t.ik_j${i + 1}y-t.ik_j${i}y;t.ik_vz=t.ik_j${i + 1}z-t.ik_j${i}z;` +
                `t.ik_vl=math.sqrt(t.ik_vx*t.ik_vx+t.ik_vy*t.ik_vy+t.ik_vz*t.ik_vz);` +
                `t.ik_vl>0.0001?{t.ik_vx=t.ik_vx/t.ik_vl;t.ik_vy=t.ik_vy/t.ik_vl;t.ik_vz=t.ik_vz/t.ik_vl;}:{t.ik_vx=${fmtNum(f[0])};t.ik_vy=${fmtNum(f[1])};t.ik_vz=${fmtNum(f[2])};};` +
                `t.ik_j${i + 1}x=t.ik_j${i}x+${L}*t.ik_vx;t.ik_j${i + 1}y=t.ik_j${i}y+${L}*t.ik_vy;t.ik_j${i + 1}z=t.ik_j${i}z+${L}*t.ik_vz;`,
        );
    }
    reachParts.push(`loop(${iterations},{${loopBody.join("")}});`);

    mb.raw(
        `t.ik_dist>=${fmtNum(totalLength - 0.001)}?{${stretchParts.join("")}}:{${reachParts.join("")}};`,
    );

    mb.assign("t.ik_w_00", "1");
    mb.assign("t.ik_w_01", "0");
    mb.assign("t.ik_w_02", "0");
    mb.assign("t.ik_w_10", "0");
    mb.assign("t.ik_w_11", "1");
    mb.assign("t.ik_w_12", "0");
    mb.assign("t.ik_w_20", "0");
    mb.assign("t.ik_w_21", "0");
    mb.assign("t.ik_w_22", "1");

    for (let i = 0; i < n; i++) {
        const bone = bones[i];
        const f = buildRestFrame(bone.segmentVec, restPoleDir, poleAngleDeg);
        const uNorm = f[0];

        mb.normalizeVec(
            "t.ik_di_x",
            "t.ik_di_y",
            "t.ik_di_z",
            `t.ik_j${i + 1}x-t.ik_j${i}x`,
            `t.ik_j${i + 1}y-t.ik_j${i}y`,
            `t.ik_j${i + 1}z-t.ik_j${i}z`,
            uNorm,
            "t.ik_dilen",
        );

        mb.assign(
            "t.ik_ldx",
            "t.ik_w_00*t.ik_di_x+t.ik_w_10*t.ik_di_y+t.ik_w_20*t.ik_di_z",
        );
        mb.assign(
            "t.ik_ldy",
            "t.ik_w_01*t.ik_di_x+t.ik_w_11*t.ik_di_y+t.ik_w_21*t.ik_di_z",
        );
        mb.assign(
            "t.ik_ldz",
            "t.ik_w_02*t.ik_di_x+t.ik_w_12*t.ik_di_y+t.ik_w_22*t.ik_di_z",
        );

        if (poleVarPrefix !== null || poleRest !== null) {
            mb.assign(
                "t.ik_le3x",
                "t.ik_w_00*t.ik_e3x+t.ik_w_10*t.ik_e3y+t.ik_w_20*t.ik_e3z",
            );
            mb.assign(
                "t.ik_le3y",
                "t.ik_w_01*t.ik_e3x+t.ik_w_11*t.ik_e3y+t.ik_w_21*t.ik_e3z",
            );
            mb.assign(
                "t.ik_le3z",
                "t.ik_w_02*t.ik_e3x+t.ik_w_12*t.ik_e3y+t.ik_w_22*t.ik_e3z",
            );
            mb.assign(
                "t.ik_edot",
                "t.ik_le3x*t.ik_ldx+t.ik_le3y*t.ik_ldy+t.ik_le3z*t.ik_ldz",
            );
            mb.normalizeVec(
                "t.ik_b3x",
                "t.ik_b3y",
                "t.ik_b3z",
                "t.ik_le3x-t.ik_edot*t.ik_ldx",
                "t.ik_le3y-t.ik_edot*t.ik_ldy",
                "t.ik_le3z-t.ik_edot*t.ik_ldz",
                f[2],
                "t.ik_b3len",
            );
            mb.assign("t.ik_b2x", "t.ik_b3y*t.ik_ldz-t.ik_b3z*t.ik_ldy");
            mb.assign("t.ik_b2y", "t.ik_b3z*t.ik_ldx-t.ik_b3x*t.ik_ldz");
            mb.assign("t.ik_b2z", "t.ik_b3x*t.ik_ldy-t.ik_b3y*t.ik_ldx");

            mb.mulBasisByTransposeConst(
                "t.ik_ldx",
                "t.ik_ldy",
                "t.ik_ldz",
                "t.ik_b2x",
                "t.ik_b2y",
                "t.ik_b2z",
                "t.ik_b3x",
                "t.ik_b3y",
                "t.ik_b3z",
                f[0],
                f[1],
                f[2],
            );
        } else {
            const ux = fmtNum(uNorm[0]);
            const uy = fmtNum(uNorm[1]);
            const uz = fmtNum(uNorm[2]);
            const px = fmtNum(f[2][0]);
            const py = fmtNum(f[2][1]);
            const pz = fmtNum(f[2][2]);
            mb.assign(
                "t.ik_cdot",
                `${ux}*t.ik_ldx+${uy}*t.ik_ldy+${uz}*t.ik_ldz`,
            );
            mb.assign("t.ik_vx", `${uy}*t.ik_ldz-${uz}*t.ik_ldy`);
            mb.assign("t.ik_vy", `${uz}*t.ik_ldx-${ux}*t.ik_ldz`);
            mb.assign("t.ik_vz", `${ux}*t.ik_ldy-${uy}*t.ik_ldx`);
            mb.raw(
                `t.ik_cdot>-0.999?{` +
                    `t.ik_inv=1/(1+t.ik_cdot);` +
                    `t.ik_m00=1+(-t.ik_vz*t.ik_vz-t.ik_vy*t.ik_vy)*t.ik_inv;` +
                    `t.ik_m01=-t.ik_vz+(t.ik_vx*t.ik_vy)*t.ik_inv;` +
                    `t.ik_m02=t.ik_vy+(t.ik_vx*t.ik_vz)*t.ik_inv;` +
                    `t.ik_m10=t.ik_vz+(t.ik_vx*t.ik_vy)*t.ik_inv;` +
                    `t.ik_m11=1+(-t.ik_vz*t.ik_vz-t.ik_vx*t.ik_vx)*t.ik_inv;` +
                    `t.ik_m12=-t.ik_vx+(t.ik_vy*t.ik_vz)*t.ik_inv;` +
                    `t.ik_m20=-t.ik_vy+(t.ik_vx*t.ik_vz)*t.ik_inv;` +
                    `t.ik_m21=t.ik_vx+(t.ik_vy*t.ik_vz)*t.ik_inv;` +
                    `t.ik_m22=1+(-t.ik_vy*t.ik_vy-t.ik_vx*t.ik_vx)*t.ik_inv;` +
                    `}:{` +
                    `t.ik_m00=${fmtNum(2 * Number(px) * Number(px) - 1)};` +
                    `t.ik_m01=${fmtNum(2 * Number(px) * Number(py))};` +
                    `t.ik_m02=${fmtNum(2 * Number(px) * Number(pz))};` +
                    `t.ik_m10=${fmtNum(2 * Number(px) * Number(py))};` +
                    `t.ik_m11=${fmtNum(2 * Number(py) * Number(py) - 1)};` +
                    `t.ik_m12=${fmtNum(2 * Number(py) * Number(pz))};` +
                    `t.ik_m20=${fmtNum(2 * Number(px) * Number(pz))};` +
                    `t.ik_m21=${fmtNum(2 * Number(py) * Number(pz))};` +
                    `t.ik_m22=${fmtNum(2 * Number(pz) * Number(pz) - 1)};` +
                    `};`,
            );
        }

        const rxVar = `${prefix}b${i}_rx`;
        const ryVar = `${prefix}b${i}_ry`;
        const rzVar = `${prefix}b${i}_rz`;
        mb.extractEulerFromM(rxVar, ryVar, rzVar);
        mb.applyConstraintAndBindOffset(
            rxVar,
            ryVar,
            rzVar,
            bone.constraint,
            bone.bindRotation,
        );

        if (i < n - 1) {
            if (hasConstraints(bone.constraint)) {
                const arx =
                    Math.abs(bone.bindRotation[0]) > 0.000001
                        ? `${rxVar}+${fmtNum(bone.bindRotation[0])}`
                        : rxVar;
                const ary =
                    Math.abs(bone.bindRotation[1]) > 0.000001
                        ? `${ryVar}+${fmtNum(bone.bindRotation[1])}`
                        : ryVar;
                const arz =
                    Math.abs(bone.bindRotation[2]) > 0.000001
                        ? `${rzVar}+${fmtNum(bone.bindRotation[2])}`
                        : rzVar;
                mb.buildMcMatFromEuler("t.ik_m", arx, ary, arz);
            }
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    mb.assign(
                        `t.ik_nw_${r}${c}`,
                        `t.ik_w_${r}0*t.ik_m0${c}+t.ik_w_${r}1*t.ik_m1${c}+t.ik_w_${r}2*t.ik_m2${c}`,
                    );
                }
            }
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    mb.assign(`t.ik_w_${r}${c}`, `t.ik_nw_${r}${c}`);
                }
            }
        }
    }

    return mb.toString();
}

function buildCcdMolang(
    prefix: string,
    bones: ResolvedBone[],
    targetVarPrefix: string,
    poleVarPrefix: string | null,
    poleRest: Vec3 | null,
    iterations: number,
) {
    const n = bones.length;
    const p0 = bones[0].pivot;
    const mb = new MolangBuilder();
    const tx = `${targetVarPrefix}tx`;
    const ty = `${targetVarPrefix}ty`;
    const tz = `${targetVarPrefix}tz`;

    for (let i = 0; i < n; i++) {
        mb.assign(`t.ik_rx${i}`, fmtNum(bones[i].bindRotation[0]));
        mb.assign(`t.ik_ry${i}`, fmtNum(bones[i].bindRotation[1]));
        mb.assign(`t.ik_rz${i}`, fmtNum(bones[i].bindRotation[2]));
    }

    if (poleVarPrefix !== null || poleRest !== null) {
        const restPoleDir = norm3(
            poleRest ? sub3(poleRest, p0) : defaultPerp(bones[0].segmentVec),
        );
        for (let i = 1; i < n; i++) {
            const b = bones[i];
            const hinge = isSingleAxisHinge(b.constraint);
            if (hinge) {
                const lim = b.constraint.limits[hinge] ?? [-180, 180];
                const gen = axisGenerator(hinge);
                const tipMovePos = cross3(gen, b.segmentVec);
                const bias = dot3(tipMovePos, restPoleDir) <= 0 ? 5 : -5;
                const clamped = Math.max(lim[0], Math.min(lim[1], bias));
                if (Math.abs(clamped) > 0.01) {
                    const bindIdx = hinge === "x" ? 0 : hinge === "y" ? 1 : 2;
                    mb.assign(
                        `t.ik_r${hinge}${i}`,
                        fmtNum(b.bindRotation[bindIdx] + clamped),
                    );
                }
            } else {
                let bestAxis: IkAxis | null = null;
                let bestSign = 1;
                let bestScore = 0;
                for (const axis of b.constraint.axes) {
                    const tipMovePos = cross3(
                        axisGenerator(axis),
                        b.segmentVec,
                    );
                    const score = -dot3(tipMovePos, restPoleDir);
                    if (Math.abs(score) > bestScore) {
                        bestScore = Math.abs(score);
                        bestAxis = axis;
                        bestSign = score >= 0 ? 1 : -1;
                    }
                }
                if (bestAxis) {
                    const lim = b.constraint.limits[bestAxis] ?? [-180, 180];
                    const clamped = Math.max(
                        lim[0],
                        Math.min(lim[1], bestSign * 5),
                    );
                    const bindIdx =
                        bestAxis === "x" ? 0 : bestAxis === "y" ? 1 : 2;
                    mb.assign(
                        `t.ik_r${bestAxis}${i}`,
                        fmtNum(b.bindRotation[bindIdx] + clamped),
                    );
                }
            }
        }
    }

    const loopMb = new MolangBuilder();

    for (let i = 0; i < n; i++) {
        const u = bones[i].segmentVec;
        loopMb.buildMcMatFromEuler(
            `t.ik_m${i}_`,
            `t.ik_rx${i}`,
            `t.ik_ry${i}`,
            `t.ik_rz${i}`,
        );
        if (i === 0) {
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    loopMb.assign(`t.ik_w0_${r}${c}`, `t.ik_m0_${r}${c}`);
                }
            }
            loopMb.assign("t.ik_j0x", fmtNum(p0[0]));
            loopMb.assign("t.ik_j0y", fmtNum(p0[1]));
            loopMb.assign("t.ik_j0z", fmtNum(p0[2]));
        } else {
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    loopMb.assign(
                        `t.ik_w${i}_${r}${c}`,
                        `t.ik_w${i - 1}_${r}0*t.ik_m${i}_0${c}+t.ik_w${i - 1}_${r}1*t.ik_m${i}_1${c}+t.ik_w${i - 1}_${r}2*t.ik_m${i}_2${c}`,
                    );
                }
            }
        }
        loopMb.assign(
            `t.ik_j${i + 1}x`,
            `t.ik_j${i}x+t.ik_w${i}_00*${fmtNum(u[0])}+t.ik_w${i}_01*${fmtNum(u[1])}+t.ik_w${i}_02*${fmtNum(u[2])}`,
        );
        loopMb.assign(
            `t.ik_j${i + 1}y`,
            `t.ik_j${i}y+t.ik_w${i}_10*${fmtNum(u[0])}+t.ik_w${i}_11*${fmtNum(u[1])}+t.ik_w${i}_12*${fmtNum(u[2])}`,
        );
        loopMb.assign(
            `t.ik_j${i + 1}z`,
            `t.ik_j${i}z+t.ik_w${i}_20*${fmtNum(u[0])}+t.ik_w${i}_21*${fmtNum(u[1])}+t.ik_w${i}_22*${fmtNum(u[2])}`,
        );
    }

    loopMb.assign("t.ik_ex", `t.ik_j${n}x`);
    loopMb.assign("t.ik_ey", `t.ik_j${n}y`);
    loopMb.assign("t.ik_ez", `t.ik_j${n}z`);

    for (let i = n - 1; i >= 0; i--) {
        const bone = bones[i];
        loopMb.assign("t.ik_wtx", `${tx}-t.ik_j${i}x`);
        loopMb.assign("t.ik_wty", `${ty}-t.ik_j${i}y`);
        loopMb.assign("t.ik_wtz", `${tz}-t.ik_j${i}z`);
        loopMb.assign("t.ik_wex", `t.ik_ex-t.ik_j${i}x`);
        loopMb.assign("t.ik_wey", `t.ik_ey-t.ik_j${i}y`);
        loopMb.assign("t.ik_wez", `t.ik_ez-t.ik_j${i}z`);

        if (i === 0) {
            loopMb.assign("t.ik_ltx", "t.ik_wtx");
            loopMb.assign("t.ik_lty", "t.ik_wty");
            loopMb.assign("t.ik_ltz", "t.ik_wtz");
            loopMb.assign("t.ik_lex", "t.ik_wex");
            loopMb.assign("t.ik_ley", "t.ik_wey");
            loopMb.assign("t.ik_lez", "t.ik_wez");
        } else {
            const p = `t.ik_w${i - 1}_`;
            loopMb.assign(
                "t.ik_ltx",
                `${p}00*t.ik_wtx+${p}10*t.ik_wty+${p}20*t.ik_wtz`,
            );
            loopMb.assign(
                "t.ik_lty",
                `${p}01*t.ik_wtx+${p}11*t.ik_wty+${p}21*t.ik_wtz`,
            );
            loopMb.assign(
                "t.ik_ltz",
                `${p}02*t.ik_wtx+${p}12*t.ik_wty+${p}22*t.ik_wtz`,
            );
            loopMb.assign(
                "t.ik_lex",
                `${p}00*t.ik_wex+${p}10*t.ik_wey+${p}20*t.ik_wez`,
            );
            loopMb.assign(
                "t.ik_ley",
                `${p}01*t.ik_wex+${p}11*t.ik_wey+${p}21*t.ik_wez`,
            );
            loopMb.assign(
                "t.ik_lez",
                `${p}02*t.ik_wex+${p}12*t.ik_wey+${p}22*t.ik_wez`,
            );
        }

        const mOld = `t.ik_m${i}_`;
        loopMb.assign(
            "t.ik_bex",
            `${mOld}00*t.ik_lex+${mOld}10*t.ik_ley+${mOld}20*t.ik_lez`,
        );
        loopMb.assign(
            "t.ik_bey",
            `${mOld}01*t.ik_lex+${mOld}11*t.ik_ley+${mOld}21*t.ik_lez`,
        );
        loopMb.assign(
            "t.ik_bez",
            `${mOld}02*t.ik_lex+${mOld}12*t.ik_ley+${mOld}22*t.ik_lez`,
        );

        const hinge = isSingleAxisHinge(bone.constraint);
        if (hinge) {
            let deltaExpr: string;
            if (hinge === "x") {
                deltaExpr =
                    "math.atan2(t.ik_lez*t.ik_lty-t.ik_ley*t.ik_ltz,t.ik_ley*t.ik_lty+t.ik_lez*t.ik_ltz)";
            } else if (hinge === "y") {
                deltaExpr =
                    "math.atan2(t.ik_lez*t.ik_ltx-t.ik_lex*t.ik_ltz,t.ik_lex*t.ik_ltx+t.ik_lez*t.ik_ltz)";
            } else {
                deltaExpr =
                    "math.atan2(t.ik_ley*t.ik_ltx-t.ik_lex*t.ik_lty,t.ik_lex*t.ik_ltx+t.ik_ley*t.ik_lty)";
            }
            loopMb.assign("t.ik_delta", deltaExpr);
            const rVar = `t.ik_r${hinge}${i}`;
            const bindVal =
                bone.bindRotation[hinge === "x" ? 0 : hinge === "y" ? 1 : 2];
            const lim = bone.constraint.limits[hinge];
            if (lim) {
                loopMb.assign(
                    rVar,
                    `math.clamp(${rVar}+t.ik_delta-${fmtNum(bindVal)},${fmtNum(lim[0])},${fmtNum(lim[1])})+${fmtNum(bindVal)}`,
                );
            } else {
                loopMb.assign(rVar, `math.min_angle(${rVar}+t.ik_delta)`);
            }
        } else {
            loopMb.normalizeVec(
                "t.ik_ux",
                "t.ik_uy",
                "t.ik_uz",
                "t.ik_lex",
                "t.ik_ley",
                "t.ik_lez",
                norm3(bone.segmentVec),
                "t.ik_ulen",
            );
            loopMb.normalizeVec(
                "t.ik_vx",
                "t.ik_vy",
                "t.ik_vz",
                "t.ik_ltx",
                "t.ik_lty",
                "t.ik_ltz",
                norm3(bone.segmentVec),
                "t.ik_vlen",
            );
            loopMb.assign(
                "t.ik_cdot",
                "t.ik_ux*t.ik_vx+t.ik_uy*t.ik_vy+t.ik_uz*t.ik_vz",
            );
            loopMb.assign("t.ik_cxv", "t.ik_uy*t.ik_vz-t.ik_uz*t.ik_vy");
            loopMb.assign("t.ik_cyv", "t.ik_uz*t.ik_vx-t.ik_ux*t.ik_vz");
            loopMb.assign("t.ik_czv", "t.ik_ux*t.ik_vy-t.ik_uy*t.ik_vx");
            loopMb.raw(
                "t.ik_cdot>-0.999?{" +
                    "t.ik_inv=1/(1+t.ik_cdot);" +
                    "t.ik_r00=1+(-t.ik_czv*t.ik_czv-t.ik_cyv*t.ik_cyv)*t.ik_inv;" +
                    "t.ik_r01=-t.ik_czv+(t.ik_cxv*t.ik_cyv)*t.ik_inv;" +
                    "t.ik_r02=t.ik_cyv+(t.ik_cxv*t.ik_czv)*t.ik_inv;" +
                    "t.ik_r10=t.ik_czv+(t.ik_cxv*t.ik_cyv)*t.ik_inv;" +
                    "t.ik_r11=1+(-t.ik_czv*t.ik_czv-t.ik_cxv*t.ik_cxv)*t.ik_inv;" +
                    "t.ik_r12=-t.ik_cxv+(t.ik_cyv*t.ik_czv)*t.ik_inv;" +
                    "t.ik_r20=-t.ik_cyv+(t.ik_cxv*t.ik_czv)*t.ik_inv;" +
                    "t.ik_r21=t.ik_cxv+(t.ik_cyv*t.ik_czv)*t.ik_inv;" +
                    "t.ik_r22=1+(-t.ik_cyv*t.ik_cyv-t.ik_cxv*t.ik_cxv)*t.ik_inv;" +
                    "}:{" +
                    "math.abs(t.ik_ux)<0.9?{t.ik_ax=0;t.ik_ay=t.ik_uz;t.ik_az=-t.ik_uy;}:{t.ik_ax=t.ik_uy;t.ik_ay=-t.ik_ux;t.ik_az=0;};" +
                    "t.ik_al=math.sqrt(t.ik_ax*t.ik_ax+t.ik_ay*t.ik_ay+t.ik_az*t.ik_az);" +
                    "t.ik_ax=t.ik_ax/t.ik_al;t.ik_ay=t.ik_ay/t.ik_al;t.ik_az=t.ik_az/t.ik_al;" +
                    "t.ik_r00=2*t.ik_ax*t.ik_ax-1;t.ik_r01=2*t.ik_ax*t.ik_ay;t.ik_r02=2*t.ik_ax*t.ik_az;" +
                    "t.ik_r10=t.ik_r01;t.ik_r11=2*t.ik_ay*t.ik_ay-1;t.ik_r12=2*t.ik_ay*t.ik_az;" +
                    "t.ik_r20=t.ik_r02;t.ik_r21=t.ik_r12;t.ik_r22=2*t.ik_az*t.ik_az-1;" +
                    "};",
            );
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    loopMb.assign(
                        `t.ik_m${r}${c}`,
                        `t.ik_r${r}0*${mOld}0${c}+t.ik_r${r}1*${mOld}1${c}+t.ik_r${r}2*${mOld}2${c}`,
                    );
                }
            }
            loopMb.extractEulerFromM(
                `t.ik_rx${i}`,
                `t.ik_ry${i}`,
                `t.ik_rz${i}`,
            );
            const axisInfo: Array<[IkAxis, string, number]> = [
                ["x", `t.ik_rx${i}`, bone.bindRotation[0]],
                ["y", `t.ik_ry${i}`, bone.bindRotation[1]],
                ["z", `t.ik_rz${i}`, bone.bindRotation[2]],
            ];
            for (const [axis, rVar, bindVal] of axisInfo) {
                if (!bone.constraint.axes.has(axis)) {
                    loopMb.assign(rVar, fmtNum(bindVal));
                    continue;
                }
                const lim = bone.constraint.limits[axis];
                if (lim) {
                    loopMb.assign(
                        rVar,
                        `math.clamp(${rVar}-${fmtNum(bindVal)},${fmtNum(lim[0])},${fmtNum(lim[1])})+${fmtNum(bindVal)}`,
                    );
                }
            }
        }

        if (i > 0) {
            loopMb.buildMcMatFromEuler(
                "t.ik_mn_",
                `t.ik_rx${i}`,
                `t.ik_ry${i}`,
                `t.ik_rz${i}`,
            );
            loopMb.assign(
                "t.ik_pex",
                "t.ik_mn_00*t.ik_bex+t.ik_mn_01*t.ik_bey+t.ik_mn_02*t.ik_bez",
            );
            loopMb.assign(
                "t.ik_pey",
                "t.ik_mn_10*t.ik_bex+t.ik_mn_11*t.ik_bey+t.ik_mn_12*t.ik_bez",
            );
            loopMb.assign(
                "t.ik_pez",
                "t.ik_mn_20*t.ik_bex+t.ik_mn_21*t.ik_bey+t.ik_mn_22*t.ik_bez",
            );
            const p = `t.ik_w${i - 1}_`;
            loopMb.assign(
                "t.ik_ex",
                `t.ik_j${i}x+${p}00*t.ik_pex+${p}01*t.ik_pey+${p}02*t.ik_pez`,
            );
            loopMb.assign(
                "t.ik_ey",
                `t.ik_j${i}y+${p}10*t.ik_pex+${p}11*t.ik_pey+${p}12*t.ik_pez`,
            );
            loopMb.assign(
                "t.ik_ez",
                `t.ik_j${i}z+${p}20*t.ik_pex+${p}21*t.ik_pey+${p}22*t.ik_pez`,
            );
        }
    }

    mb.raw(`loop(${iterations},{${loopMb.toString()}});`);

    for (let i = 0; i < n; i++) {
        const b = bones[i];
        mb.assign(
            `${prefix}b${i}_rx`,
            Math.abs(b.bindRotation[0]) > 0.000001
                ? `t.ik_rx${i}-${fmtNum(b.bindRotation[0])}`
                : `t.ik_rx${i}`,
        );
        mb.assign(
            `${prefix}b${i}_ry`,
            Math.abs(b.bindRotation[1]) > 0.000001
                ? `t.ik_ry${i}-${fmtNum(b.bindRotation[1])}`
                : `t.ik_ry${i}`,
        );
        mb.assign(
            `${prefix}b${i}_rz`,
            Math.abs(b.bindRotation[2]) > 0.000001
                ? `t.ik_rz${i}-${fmtNum(b.bindRotation[2])}`
                : `t.ik_rz${i}`,
        );
    }

    return mb.toString();
}

function captureVecExpr(varName: string, baseOffset: number) {
    if (Math.abs(baseOffset) < 0.000001) {
        return `${varName}=this;return 0;`;
    }
    return `${varName}=${fmtNum(baseOffset)}+this;return 0;`;
}

/** Negates a Molang boolean expression, omitting outer parentheses for simple identifiers or single calls. */
function negateMolangCondition(cond: string) {
    const trimmed = cond.trim();
    const isSimple = /^[a-z_][a-z0-9_.]*(\([^()]*\))?$/i.test(trimmed);
    return isSimple ? `!${trimmed}` : `!(${trimmed})`;
}

/** Pure generator returning live target-following IK animations, controllers, and entity metadata. */
export function generateIkAssets(
    config: IkRigConfig,
    geoJson: any,
): IkGenerationResult {
    if (typeof config.namespace !== "string" || config.namespace.length === 0) {
        throw new Error("IK rig config requires a 'namespace' string.");
    }
    if (!config.entity) {
        throw new Error("IK rig config requires an 'entity' name.");
    }
    if (!Array.isArray(config.chains) || config.chains.length === 0) {
        throw new Error("IK rig config must specify at least one chain.");
    }

    const generateController = config.generateController ?? true;
    const geometry = parseGeoGeometry(geoJson, config.geometryId);
    const geoBones: GeoBone[] = geometry.bones ?? [];
    const boneMap = new Map<string, GeoBone>();
    for (const bone of geoBones) {
        boneMap.set(bone.name, bone);
    }

    const animations: Record<string, any> = {};
    const animationControllers: Record<string, any> = {};
    const entityInit: string[] = [];
    const entityAnimations: Record<string, string> = {};
    const entityAnimate: string[] = [];
    const generatedChains: GeneratedChainInfo[] = [];

    for (const chain of config.chains) {
        if (chain.bones.length < 2) {
            throw new Error(
                `IK chain "${chain.name}" requires at least 2 bones.`,
            );
        }

        const rawNames = chain.bones.map((b) =>
            typeof b === "string" ? b : b.name,
        );
        const chainBoneSet = new Set(rawNames);
        for (let i = 0; i < rawNames.length; i++) {
            const bone = boneMap.get(rawNames[i]);
            if (!bone) {
                throw new Error(
                    `IK chain "${chain.name}" references missing bone "${rawNames[i]}".`,
                );
            }
            if (i > 0 && bone.parent !== rawNames[i - 1]) {
                throw new Error(
                    `IK chain "${chain.name}" bone "${rawNames[i]}" has parent "${bone.parent ?? "<none>"}", expected "${rawNames[i - 1]}".`,
                );
            }
        }

        const rootBone = boneMap.get(rawNames[0])!;
        const targetBone = boneMap.get(chain.target);
        if (!targetBone) {
            throw new Error(
                `IK chain "${chain.name}" target bone "${chain.target}" not found in geometry.`,
            );
        }
        const poleBone = chain.poleTarget
            ? boneMap.get(chain.poleTarget)
            : undefined;
        if (chain.poleTarget && !poleBone) {
            throw new Error(
                `IK chain "${chain.name}" poleTarget bone "${chain.poleTarget}" not found in geometry.`,
            );
        }

        // Guard against circular parenting where a marker moves with the IK chain itself.
        const chainAncestors = computeAncestorPath(rootBone.parent, boneMap);
        const targetAncestors = computeAncestorPath(targetBone.parent, boneMap);
        if (targetAncestors.some((b) => chainBoneSet.has(b.name))) {
            throw new Error(
                `IK chain "${chain.name}" target "${chain.target}" cannot be a descendant of the IK chain.`,
            );
        }
        const poleAncestors = poleBone
            ? computeAncestorPath(poleBone.parent, boneMap)
            : [];
        if (poleBone && poleAncestors.some((b) => chainBoneSet.has(b.name))) {
            throw new Error(
                `IK chain "${chain.name}" poleTarget "${chain.poleTarget}" cannot be a descendant of the IK chain.`,
            );
        }

        // Determine end-effector rest position.
        const lastRawBone = boneMap.get(rawNames[rawNames.length - 1])!;
        const lastPivot: Vec3 = lastRawBone.pivot ?? [0, 0, 0];
        let endEffectorModelPos: Vec3 | null = null;
        if (chain.endEffector) {
            const childBone = boneMap.get(chain.endEffector);
            if (childBone) {
                if (childBone.parent !== lastRawBone.name) {
                    throw new Error(
                        `IK chain "${chain.name}" endEffector "${chain.endEffector}" must be parented to "${lastRawBone.name}".`,
                    );
                }
                endEffectorModelPos = childBone.pivot ?? [0, 0, 0];
            } else if (lastRawBone.locators?.[chain.endEffector]) {
                endEffectorModelPos = extractLocatorPos(
                    lastRawBone.locators[chain.endEffector],
                );
            } else {
                throw new Error(
                    `IK chain "${chain.name}" endEffector "${chain.endEffector}" not found as child bone or locator.`,
                );
            }
        } else if (chain.tipOffset) {
            endEffectorModelPos = add3(lastPivot, chain.tipOffset);
        } else {
            const child = geoBones.find((b) => b.parent === lastRawBone.name);
            if (child?.pivot) {
                endEffectorModelPos = child.pivot;
            } else if (lastRawBone.locators) {
                const firstLoc = Object.values(lastRawBone.locators)[0];
                endEffectorModelPos = extractLocatorPos(firstLoc);
            }
        }
        if (!endEffectorModelPos) {
            throw new Error(
                `IK chain "${chain.name}" has no endEffector or tipOffset and none could be inferred from "${lastRawBone.name}".`,
            );
        }

        // Resolve chain bones.
        const resolvedBones: ResolvedBone[] = [];
        for (let i = 0; i < chain.bones.length; i++) {
            const spec = chain.bones[i];
            const bName = typeof spec === "string" ? spec : spec.name;
            const inlineCon =
                typeof spec === "string" ? undefined : spec.constraint;
            const mappedCon = chain.constraints?.[bName];
            const constraint = normalizeConstraint(inlineCon, mappedCon);
            const geoBone = boneMap.get(bName)!;
            const pivotModel: Vec3 = geoBone.pivot ?? [0, 0, 0];
            const nextPivotModel: Vec3 =
                i < chain.bones.length - 1
                    ? (boneMap.get(rawNames[i + 1])!.pivot ?? [0, 0, 0])
                    : endEffectorModelPos;
            const segVec = sub3(nextPivotModel, pivotModel);
            const segLen = len3(segVec);
            if (segLen < 0.0001) {
                throw new Error(
                    `IK chain "${chain.name}" bone "${bName}" has zero length to the next joint.`,
                );
            }
            resolvedBones.push({
                name: bName,
                pivot: pivotModel,
                bindRotation: geoBone.rotation ?? [0, 0, 0],
                segmentVec: segVec,
                segmentLength: segLen,
                constraint,
            });
        }

        const chainIdent = sanitizeIdent(chain.name);
        const prefix = `v.ik_${chainIdent}_`;
        const defaultEnabled = chain.defaultEnabled ?? true;
        const targetSource = chain.targetSource ?? "bone";
        const poleAngle = chain.poleAngle ?? 0;

        // Cross-parent LCA resolution for target and optional pole target.
        const targetLca =
            targetSource === "bone"
                ? findLowestCommonAncestor(chainAncestors, targetAncestors)
                : { upBones: [] as GeoBone[], downBones: [] as GeoBone[] };
        const poleLca =
            targetSource === "bone" && poleBone
                ? findLowestCommonAncestor(chainAncestors, poleAncestors)
                : { upBones: [] as GeoBone[], downBones: [] as GeoBone[] };

        const targetNeedsTransform =
            targetLca.upBones.length > 0 || targetLca.downBones.length > 0;
        const poleNeedsTransform =
            Boolean(poleBone) &&
            (poleLca.upBones.length > 0 || poleLca.downBones.length > 0);

        const ancestorStemMap = new Map<string, string>();
        const capturedAncestors: Array<{
            name: string;
            stem: string;
            bindRotation: Vec3;
        }> = [];
        if (targetSource === "bone") {
            const uniqueAncestors = [
                ...targetLca.upBones,
                ...targetLca.downBones,
                ...poleLca.upBones,
                ...poleLca.downBones,
            ];
            for (const anc of uniqueAncestors) {
                if (!ancestorStemMap.has(anc.name)) {
                    const stem = `${prefix}a${capturedAncestors.length}_`;
                    ancestorStemMap.set(anc.name, stem);
                    capturedAncestors.push({
                        name: anc.name,
                        stem,
                        bindRotation: anc.rotation ?? [0, 0, 0],
                    });
                }
            }
        }

        const rawTargetRest: Vec3 = targetBone.pivot ?? [0, 0, 0];
        const rawPoleRest: Vec3 | null = poleBone
            ? (poleBone.pivot ?? [0, 0, 0])
            : null;
        const targetRest = targetNeedsTransform
            ? applyRestChainSpace(
                  rawTargetRest,
                  targetLca.upBones,
                  targetLca.downBones,
              )
            : rawTargetRest;
        const poleRest =
            rawPoleRest && poleNeedsTransform
                ? applyRestChainSpace(
                      rawPoleRest,
                      poleLca.upBones,
                      poleLca.downBones,
                  )
                : rawPoleRest;

        let solver = chain.solver ?? "auto";
        if (solver === "auto") {
            if (
                resolvedBones.length === 2 &&
                !isSingleAxisHinge(resolvedBones[0].constraint) &&
                resolvedBones[0].constraint.axes.size >= 2
            ) {
                solver = "analytic_2bone";
            } else {
                const anyConstrained = resolvedBones.some((b) =>
                    hasConstraints(b.constraint),
                );
                solver = anyConstrained ? "ccd" : "fabrik";
            }
        }

        const ancestorMb = new MolangBuilder();
        if (targetNeedsTransform) {
            emitAncestorTransformMolang(
                ancestorMb,
                `${prefix}rt`,
                `${prefix}t`,
                targetLca.upBones,
                targetLca.downBones,
                ancestorStemMap,
            );
        }
        if (poleNeedsTransform) {
            emitAncestorTransformMolang(
                ancestorMb,
                `${prefix}rp`,
                `${prefix}p`,
                poleLca.upBones,
                poleLca.downBones,
                ancestorStemMap,
            );
        }

        const solveTargetPrefix = targetSource === "bone" ? "t.ik_s" : prefix;
        const solvePolePrefix = poleRest
            ? targetSource === "bone"
                ? "t.ik_s"
                : prefix
            : null;
        if (targetSource === "bone") {
            ancestorMb.assign("t.ik_stx", `${prefix}tx-${prefix}r0x`);
            ancestorMb.assign("t.ik_sty", `${prefix}ty-${prefix}r0y`);
            ancestorMb.assign("t.ik_stz", `${prefix}tz-${prefix}r0z`);
            if (poleRest) {
                ancestorMb.assign("t.ik_spx", `${prefix}px-${prefix}r0x`);
                ancestorMb.assign("t.ik_spy", `${prefix}py-${prefix}r0y`);
                ancestorMb.assign("t.ik_spz", `${prefix}pz-${prefix}r0z`);
            }
        }

        const coreSolveMolang =
            solver === "analytic_2bone"
                ? buildAnalytic2BoneMolang(
                      prefix,
                      resolvedBones,
                      solveTargetPrefix,
                      solvePolePrefix,
                      poleRest,
                      poleAngle,
                  )
                : solver === "ccd"
                  ? buildCcdMolang(
                        prefix,
                        resolvedBones,
                        solveTargetPrefix,
                        solvePolePrefix,
                        poleRest,
                        chain.iterations ?? 10,
                    )
                  : buildFabrikMolang(
                        prefix,
                        resolvedBones,
                        solveTargetPrefix,
                        solvePolePrefix,
                        poleRest,
                        poleAngle,
                        chain.iterations ?? 8,
                    );
        const solveMolang = ancestorMb.toString() + coreSolveMolang;

        // Initialize all IK variables cleanly on spawn so Bedrock emits zero unknown-variable errors.
        if (generateController) {
            entityInit.push(`${prefix}enabled=${defaultEnabled ? 1 : 0};`);
        }
        entityInit.push(`${prefix}tx=${fmtNum(targetRest[0])};`);
        entityInit.push(`${prefix}ty=${fmtNum(targetRest[1])};`);
        entityInit.push(`${prefix}tz=${fmtNum(targetRest[2])};`);
        if (targetSource === "bone") {
            entityInit.push(`${prefix}r0x=0;`);
            entityInit.push(`${prefix}r0y=0;`);
            entityInit.push(`${prefix}r0z=0;`);
        }
        if (targetNeedsTransform) {
            entityInit.push(`${prefix}rtx=${fmtNum(rawTargetRest[0])};`);
            entityInit.push(`${prefix}rty=${fmtNum(rawTargetRest[1])};`);
            entityInit.push(`${prefix}rtz=${fmtNum(rawTargetRest[2])};`);
        }
        if (poleRest && rawPoleRest) {
            entityInit.push(`${prefix}px=${fmtNum(poleRest[0])};`);
            entityInit.push(`${prefix}py=${fmtNum(poleRest[1])};`);
            entityInit.push(`${prefix}pz=${fmtNum(poleRest[2])};`);
            if (poleNeedsTransform) {
                entityInit.push(`${prefix}rpx=${fmtNum(rawPoleRest[0])};`);
                entityInit.push(`${prefix}rpy=${fmtNum(rawPoleRest[1])};`);
                entityInit.push(`${prefix}rpz=${fmtNum(rawPoleRest[2])};`);
            }
        }
        for (const anc of capturedAncestors) {
            entityInit.push(`${anc.stem}tx=0;`);
            entityInit.push(`${anc.stem}ty=0;`);
            entityInit.push(`${anc.stem}tz=0;`);
            entityInit.push(`${anc.stem}rx=${fmtNum(anc.bindRotation[0])};`);
            entityInit.push(`${anc.stem}ry=${fmtNum(anc.bindRotation[1])};`);
            entityInit.push(`${anc.stem}rz=${fmtNum(anc.bindRotation[2])};`);
        }
        for (let i = 0; i < resolvedBones.length; i++) {
            entityInit.push(`${prefix}b${i}_rx=0;`);
            entityInit.push(`${prefix}b${i}_ry=0;`);
            entityInit.push(`${prefix}b${i}_rz=0;`);
        }

        const solveAnimAlias = `ik_solve_${chainIdent}`;
        const solveAnimId = `animation.${config.namespace}.${config.entity}.ik_solve.${chainIdent}`;

        // Pass 1 (bone targetSource): capture live animated offsets via `this` without modifying target/pole/ancestors.
        // Subtract bind-pose local position (Bedrock `this` includes it), whereas `this` on rotation already equals `bindRotation + delta`.
        let readAnimAlias: string | undefined;
        let readAnimId: string | undefined;
        if (targetSource === "bone") {
            readAnimAlias = `ik_read_${chainIdent}`;
            readAnimId = `animation.${config.namespace}.${config.entity}.ik_read.${chainIdent}`;
            const readBones: Record<string, any> = {};

            const targetOutVar = targetNeedsTransform
                ? `${prefix}rt`
                : `${prefix}t`;
            const targetBindLocal = getBedrockBindLocalPos(targetBone, boneMap);
            const targetReadBase = sub3(rawTargetRest, targetBindLocal);
            readBones[chain.target] = {
                position: [
                    captureVecExpr(`${targetOutVar}x`, targetReadBase[0]),
                    captureVecExpr(`${targetOutVar}y`, targetReadBase[1]),
                    captureVecExpr(`${targetOutVar}z`, targetReadBase[2]),
                ],
            };

            const rootBindLocal = getBedrockBindLocalPos(rootBone, boneMap);
            const rootReadBase = scale3(rootBindLocal, -1);
            readBones[resolvedBones[0].name] = {
                position: [
                    captureVecExpr(`${prefix}r0x`, rootReadBase[0]),
                    captureVecExpr(`${prefix}r0y`, rootReadBase[1]),
                    captureVecExpr(`${prefix}r0z`, rootReadBase[2]),
                ],
            };

            if (chain.poleTarget && rawPoleRest && poleBone) {
                const poleOutVar = poleNeedsTransform
                    ? `${prefix}rp`
                    : `${prefix}p`;
                const poleBindLocal = getBedrockBindLocalPos(poleBone, boneMap);
                const poleReadBase = sub3(rawPoleRest, poleBindLocal);
                readBones[chain.poleTarget] = {
                    position: [
                        captureVecExpr(`${poleOutVar}x`, poleReadBase[0]),
                        captureVecExpr(`${poleOutVar}y`, poleReadBase[1]),
                        captureVecExpr(`${poleOutVar}z`, poleReadBase[2]),
                    ],
                };
            }

            for (const anc of capturedAncestors) {
                const ancBone = boneMap.get(anc.name)!;
                const ancPosReadBase = scale3(
                    getBedrockBindLocalPos(ancBone, boneMap),
                    -1,
                );
                readBones[anc.name] = {
                    position: [
                        captureVecExpr(`${anc.stem}tx`, ancPosReadBase[0]),
                        captureVecExpr(`${anc.stem}ty`, ancPosReadBase[1]),
                        captureVecExpr(`${anc.stem}tz`, ancPosReadBase[2]),
                    ],
                    rotation: [
                        captureVecExpr(`${anc.stem}rx`, 0),
                        captureVecExpr(`${anc.stem}ry`, 0),
                        captureVecExpr(`${anc.stem}rz`, 0),
                    ],
                };
            }

            animations[readAnimId] = {
                loop: true,
                override_previous_animation: false,
                bones: readBones,
            };
            entityAnimations[readAnimAlias] = readAnimId;
        }

        // Pass 2: solve IK and apply constraints onto chain bones only.
        const solveBones: Record<string, any> = {};
        for (let i = 0; i < resolvedBones.length; i++) {
            const bName = resolvedBones[i].name;
            const rxExpr =
                i === 0
                    ? `${solveMolang}return ${prefix}b0_rx;`
                    : `${prefix}b${i}_rx`;
            solveBones[bName] = {
                rotation: [rxExpr, `${prefix}b${i}_ry`, `${prefix}b${i}_rz`],
            };
        }

        animations[solveAnimId] = {
            loop: true,
            override_previous_animation:
                chain.overridePreviousAnimation ?? true,
            bones: solveBones,
        };
        entityAnimations[solveAnimAlias] = solveAnimId;

        let ctrlAlias: string | undefined;
        let ctrlId: string | undefined;
        if (generateController) {
            ctrlAlias = `ac.ik.${chainIdent}`;
            ctrlId = `controller.animation.${config.namespace}.${config.entity}.ik.${chainIdent}`;
            const blend = chain.blendTransition ?? 0.15;
            const enableCond = (chain.enableCondition ?? `${prefix}enabled`)
                .trim()
                .toLowerCase();
            const enabledAnimations = readAnimAlias
                ? [readAnimAlias, solveAnimAlias]
                : [solveAnimAlias];
            animationControllers[ctrlId] = {
                initial_state: defaultEnabled ? "enabled" : "disabled",
                states: {
                    disabled: {
                        blend_transition: blend,
                        transitions: [{ enabled: enableCond }],
                    },
                    enabled: {
                        animations: enabledAnimations,
                        blend_transition: blend,
                        transitions: [
                            { disabled: negateMolangCondition(enableCond) },
                        ],
                    },
                },
            };

            entityAnimations[ctrlAlias] = ctrlId;
            entityAnimate.push(ctrlAlias);
        }

        generatedChains.push({
            name: chain.name,
            varPrefix: prefix,
            solver,
            targetSource,
            solveMolang,
            readAnimationId: readAnimId,
            solveAnimationId: solveAnimId,
            controllerId: ctrlId,
            readAlias: readAnimAlias,
            solveAlias: solveAnimAlias,
            controllerAlias: ctrlAlias,
            bones: resolvedBones,
            endEffectorPos: endEffectorModelPos,
            targetRest,
            rawTargetRest,
            poleRest: poleRest ?? undefined,
            rawPoleRest: rawPoleRest ?? undefined,
            capturedAncestors,
        });
    }

    return {
        animationFile: {
            format_version: "1.8.0",
            animations,
        },
        controllerFile: generateController
            ? {
                  format_version: "1.10.0",
                  animation_controllers: animationControllers,
              }
            : undefined,
        entityInit,
        entityAnimations,
        entityAnimate,
        chains: generatedChains,
    };
}

/** Idempotently patches `<entity>.entity.json` in place, keeping user animations/scripts before IK controllers. */
export function patchEntityJson(
    entityJson: any,
    generated: IkGenerationResult,
    config: IkRigConfig,
) {
    const out = structuredClone(entityJson ?? {});
    if (!out["minecraft:client_entity"]) {
        out["minecraft:client_entity"] = {};
    }
    const clientEntity = out["minecraft:client_entity"];
    if (!clientEntity.description) {
        clientEntity.description = {};
    }
    const desc = clientEntity.description;
    if (!desc.animations) {
        desc.animations = {};
    }
    if (!desc.scripts) {
        desc.scripts = {};
    }

    // Remove only prior baked IK aliases while preserving user animations (e.g. `ik_target_demo`).
    const legacyAnimPrefix = `animation.${config.namespace}.${config.entity}.ik.`;
    const legacyCtrlPrefix = `controller.animation.${config.namespace}.${config.entity}.ik.`;
    const legacyAllId = `animation.${config.namespace}.${config.entity}.ik_all`;
    for (const [alias, target] of Object.entries(desc.animations)) {
        const isBakedKey =
            /^ik_(read|solve|ctrl)_/.test(alias) ||
            /^ac\.ik\./.test(alias) ||
            alias === "ik_all";
        const isLegacyTarget =
            typeof target === "string" &&
            /^ik_/.test(alias) &&
            (target.startsWith(legacyAnimPrefix) ||
                target.startsWith(legacyCtrlPrefix) ||
                target === legacyAllId);
        if (isBakedKey || isLegacyTarget) {
            delete desc.animations[alias];
        }
    }
    for (const [alias, target] of Object.entries(generated.entityAnimations)) {
        desc.animations[alias] = target;
    }

    const existingInit: string[] = Array.isArray(desc.scripts.initialize)
        ? desc.scripts.initialize
        : [];
    const userInit = existingInit.filter(
        (entry) =>
            typeof entry !== "string" || !/^(?:v|variable)\.ik_/i.test(entry),
    );
    const nextInit = [...userInit, ...generated.entityInit];
    if (nextInit.length > 0) {
        desc.scripts.initialize = nextInit;
    } else {
        delete desc.scripts.initialize;
    }

    const existingAnimate: any[] = Array.isArray(desc.scripts.animate)
        ? desc.scripts.animate
        : [];
    const userAnimate = existingAnimate.filter((entry) => {
        if (typeof entry === "string") {
            return !/^ik_ctrl_/.test(entry) && !/^ac\.ik\./.test(entry);
        }
        return true;
    });
    const nextAnimate = [...userAnimate, ...generated.entityAnimate];
    if (nextAnimate.length > 0) {
        desc.scripts.animate = nextAnimate;
    } else {
        delete desc.scripts.animate;
    }

    // Strip only legacy generated pre_animation solver blobs while preserving user pre_animation scripts.
    if (Array.isArray(desc.scripts.pre_animation)) {
        const cleanedPreAnim = desc.scripts.pre_animation.filter(
            (entry: unknown) => {
                if (typeof entry !== "string") return true;
                const isLegacyBakedPreAnim =
                    /^(?:v|variable)\.ik_/i.test(entry) &&
                    entry.includes("t.ik_") &&
                    entry.includes(";(");
                return !isLegacyBakedPreAnim;
            },
        );
        if (cleanedPreAnim.length > 0) {
            desc.scripts.pre_animation = cleanedPreAnim;
        } else {
            delete desc.scripts.pre_animation;
        }
    }

    if (Object.keys(desc.scripts).length === 0) {
        delete desc.scripts;
    }

    return out;
}

function resolveConfigPath(
    rawPath: string,
    configPath: string,
    configDir: string,
    workRoot: string,
) {
    if (rawPath.startsWith(":")) {
        const rest = rawPath.slice(1).replace(/^[/\\]+/, "");
        if (rest.length === 0) {
            throw new Error(
                `IK config "${configPath}" has empty root-relative path "${rawPath}".`,
            );
        }
        return resolve(workRoot, rest);
    }
    return resolve(configDir, rawPath);
}

/** Resolves and validates input and output paths relative to an IK config file or leading `:` from Regolith's working root. */
export function resolveIkConfigPaths(
    configPath: string,
    config: IkRigConfig,
    workRoot = Deno.cwd(),
) {
    const absConfigPath = isAbsolute(configPath)
        ? configPath
        : resolve(workRoot, configPath);
    const configDir = dirname(absConfigPath);
    if (typeof config.geometry !== "string" || config.geometry.length === 0) {
        throw new Error(
            `IK config "${configPath}" is missing required field "geometry".`,
        );
    }
    if (
        typeof config.entityFile !== "string" ||
        config.entityFile.length === 0
    ) {
        throw new Error(
            `IK config "${configPath}" is missing required field "entityFile".`,
        );
    }
    const generateController = config.generateController ?? true;
    return {
        absConfigPath,
        configDir,
        geoPath: resolveConfigPath(
            config.geometry,
            configPath,
            configDir,
            workRoot,
        ),
        entityPath: resolveConfigPath(
            config.entityFile,
            configPath,
            configDir,
            workRoot,
        ),
        animOutPath: resolveConfigPath(
            config.animationOutput ?? `${config.entity}.ik.animation.json`,
            configPath,
            configDir,
            workRoot,
        ),
        ctrlOutPath: generateController
            ? resolveConfigPath(
                  config.controllerOutput ?? `${config.entity}.ik.rp_ac.json`,
                  configPath,
                  configDir,
                  workRoot,
              )
            : undefined,
    };
}

/** Bakes a `.ik.json` config into animation, optional animation controller, and created/patched `.entity.json`. */
export function bakeIkConfigFile(
    configPath: string,
    options: { dryRun?: boolean } = {},
) {
    const absConfigPath = isAbsolute(configPath)
        ? configPath
        : resolve(Deno.cwd(), configPath);
    const config = JSONC.parse(
        Deno.readTextFileSync(absConfigPath),
    ) as unknown as IkRigConfig;
    const { geoPath, entityPath, animOutPath, ctrlOutPath } =
        resolveIkConfigPaths(configPath, config);

    const geoJson = JSONC.parse(Deno.readTextFileSync(geoPath));
    const generated = generateIkAssets(config, geoJson);

    let entityJson: any = {};
    let entityCreated = false;
    let rawEntityText: string | null = null;
    try {
        rawEntityText = Deno.readTextFileSync(entityPath);
    } catch (err) {
        if (err instanceof Deno.errors.NotFound) {
            entityCreated = true;
        } else {
            throw new Error(
                `Failed to read entity JSON at ${entityPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
    if (rawEntityText !== null) {
        try {
            entityJson = JSONC.parse(rawEntityText);
        } catch (err) {
            throw new Error(
                `Failed to parse entity JSON at ${entityPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
    const patchedEntity = patchEntityJson(entityJson, generated, config);

    if (!options.dryRun) {
        Deno.mkdirSync(dirname(animOutPath), { recursive: true });
        Deno.writeTextFileSync(
            animOutPath,
            JSON.stringify(generated.animationFile, null, "\t") + "\n",
        );
        if (ctrlOutPath && generated.controllerFile) {
            Deno.mkdirSync(dirname(ctrlOutPath), { recursive: true });
            Deno.writeTextFileSync(
                ctrlOutPath,
                JSON.stringify(generated.controllerFile, null, "\t") + "\n",
            );
        }
        Deno.mkdirSync(dirname(entityPath), { recursive: true });
        Deno.writeTextFileSync(
            entityPath,
            JSON.stringify(patchedEntity, null, "\t") + "\n",
        );
    }

    return {
        configPath: absConfigPath,
        animationPath: animOutPath,
        controllerPath: ctrlOutPath,
        entityPath,
        entityCreated,
        generated,
        patchedEntity,
    };
}

function findIkConfigs(dir: string, out: string[] = []): string[] {
    for (const entry of Deno.readDirSync(dir)) {
        const full = join(dir, entry.name);
        if (entry.isDirectory) {
            findIkConfigs(full, out);
        } else if (entry.isFile && entry.name.endsWith(".ik.json")) {
            out.push(full);
        }
    }
    return out.sort();
}

/** Parses CLI arguments and optional Regolith JSON filter settings. */
export function parseFilterArgs(args: string[]) {
    let dryRun = false;
    let showHelp = false;
    const targets: string[] = [];
    let idx = 0;

    if (args.length > 0 && args[0].trimStart().startsWith("{")) {
        const settings = JSON.parse(args[0]) as {
            dryRun?: unknown;
            targets?: unknown;
        };
        if (typeof settings.dryRun === "boolean") {
            dryRun = settings.dryRun;
        }
        if (Array.isArray(settings.targets)) {
            for (const target of settings.targets) {
                if (typeof target !== "string" || target.length === 0) {
                    throw new Error(
                        "Filter settings 'targets' entries must be non-empty strings.",
                    );
                }
                targets.push(target);
            }
        }
        idx = 1;
    }

    for (; idx < args.length; idx++) {
        const arg = args[idx];
        if (arg === "--dry-run") {
            dryRun = true;
        } else if (arg === "-h" || arg === "--help") {
            showHelp = true;
        } else if (arg === "--all") {
            continue;
        } else if (arg.startsWith("-")) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            targets.push(arg);
        }
    }

    return { dryRun, showHelp, targets };
}

function printUsage() {
    console.log(
        [
            "Usage:",
            "  regolith apply-filter bake_ik",
            "  regolith apply-filter bake_ik <data/...config.ik.json...>",
            "  regolith apply-filter bake_ik -- --dry-run",
            "",
            "Options:",
            "  --dry-run   Compute outputs without writing files",
            "  -h, --help  Show this help message",
        ].join("\n"),
    );
}

if (import.meta.main) {
    let parsed: ReturnType<typeof parseFilterArgs>;
    try {
        parsed = parseFilterArgs(Deno.args);
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        Deno.exit(1);
    }
    if (parsed.showHelp) {
        printUsage();
        Deno.exit(0);
    }

    let targets = parsed.targets;
    if (targets.length === 0) {
        const dataDir = resolve(Deno.cwd(), "data");
        let dataStat: Deno.FileInfo | null = null;
        try {
            dataStat = Deno.statSync(dataDir);
        } catch {
            dataStat = null;
        }
        if (!dataStat?.isDirectory) {
            console.error(
                'Expected Regolith working directory with a "data/" folder. Run via: regolith apply-filter bake_ik',
            );
            Deno.exit(1);
        }
        targets = findIkConfigs(dataDir);
    }

    if (targets.length === 0) {
        console.error("No .ik.json config files found.");
        Deno.exit(1);
    }

    for (const target of targets) {
        const res = bakeIkConfigFile(target, { dryRun: parsed.dryRun });
        const verb = parsed.dryRun ? "[dry-run] Would bake" : "Baked";
        const outputs = [relative(Deno.cwd(), res.animationPath)];
        if (res.controllerPath) {
            outputs.push(relative(Deno.cwd(), res.controllerPath));
        }
        const entityAction = res.entityCreated ? "created" : "patched";
        console.log(
            `${verb} ${relative(Deno.cwd(), res.configPath)} -> ${outputs.join(", ")}, ${entityAction} ${relative(Deno.cwd(), res.entityPath)}`,
        );
    }
}
