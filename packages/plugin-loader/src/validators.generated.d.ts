import type { ErrorObject } from "ajv";

export type GeneratedValidator = ((data: unknown) => boolean) & {
  errors?: ErrorObject[] | null;
};

export declare const validateAbilityFn: GeneratedValidator;
export declare const validateManifestFn: GeneratedValidator;
export declare const validateTraitFn: GeneratedValidator;
export declare const validateUnitFn: GeneratedValidator;
