import { Ajv, type ValidateFunction, type SchemaObject } from 'ajv';
import factsSchema from '../../schema/facts-v1alpha1.json' with { type: 'json' };
import planSchema from '../../schema/plan-v1.json' with { type: 'json' };

const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addSchema(planSchema);
ajv.addSchema(factsSchema);

const versionField = { const: 1 };

const outputSchemas = Object.freeze({
  helpText: {
    title: 'sbx CLI usage text',
    type: 'string',
    minLength: 1,
  },
  helpJson: {
    title: 'sbx CLI usage JSON',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'usage'],
    properties: {
      version: versionField,
      usage: { type: 'string', minLength: 1 },
    },
  },
  planReport: {
    $ref: `${planSchema.$id}#/definitions/report`,
  },
  detect: {
    $ref: factsSchema.$id,
  },
  inventory: {
    title: 'sbx inventory report',
    type: 'object',
    required: ['version', 'tree', 'source', 'workloads', 'storage'],
    properties: {
      version: versionField,
      tree: { type: 'object', required: ['root'] },
      source: { type: 'object', required: ['kind'] },
      workloads: { type: 'array', items: { type: 'object', required: ['id'] } },
      storage: { type: 'array', items: { type: 'object' } },
    },
  },
  doctor: {
    title: 'sbx doctor report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'tree', 'profile', 'prerequisites'],
    properties: {
      version: versionField,
      tree: { type: 'object', required: ['root'] },
      profile: { type: 'object', required: ['name'] },
      prerequisites: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'status'],
          properties: {
            id: { type: 'string' },
            status: { enum: ['ready', 'missing'] },
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
      },
    },
  },
  initPlain: {
    title: 'sbx init report',
    type: 'object',
    required: ['version', 'overlay', 'unresolved'],
    properties: {
      version: versionField,
      overlay: { type: 'object' },
      unresolved: { type: 'array', items: { type: 'object' } },
      written: { type: 'string' },
    },
  },
  initDetected: {
    title: 'sbx init --detect report',
    type: 'object',
    required: ['version', 'tree', 'apiVersion', 'file', 'draft', 'overlay', 'proposal', 'matching', 'decisions', 'unresolved', 'machine', 'warnings', 'limits'],
    properties: {
      version: versionField,
      tree: { type: 'object', required: ['root'] },
      apiVersion: { type: 'string' },
      file: { type: 'string' },
      draft: { type: 'string' },
      overlay: { type: 'object' },
      proposal: { type: 'array' },
      matching: { type: 'array' },
      decisions: { type: 'array' },
      unresolved: { type: 'array' },
      machine: { type: 'object' },
      warnings: { type: 'array' },
      limits: { type: 'object' },
      written: { type: 'string' },
    },
  },
  ls: {
    title: 'sbx ls report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'runs', 'pending'],
    properties: {
      version: versionField,
      runs: { type: 'array', items: { type: 'object', required: ['id', 'status'] } },
      pending: { type: 'array', items: { type: 'string' } },
    },
  },
  status: {
    title: 'sbx status report',
    type: 'object',
    required: ['version', 'id', 'status'],
    properties: {
      version: versionField,
      id: { type: 'string' },
      status: { type: 'string' },
    },
  },
  check: {
    title: 'sbx check report',
    type: 'object',
    required: ['version', 'id', 'checks'],
    properties: {
      version: versionField,
      id: { type: 'string' },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'status'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string' },
            status: { enum: ['passed', 'failed'] },
            code: { type: 'string' },
          },
        },
      },
    },
  },
  logs: {
    title: 'sbx logs report',
    type: 'object',
    required: ['version', 'id', 'text'],
    properties: {
      version: versionField,
      id: { type: 'string' },
      text: { type: 'string' },
      truncated: { type: 'boolean' },
    },
  },
  down: {
    title: 'sbx down report',
    type: 'object',
    required: ['version', 'id', 'issues'],
    properties: {
      version: versionField,
      id: { type: 'string' },
      issues: { type: 'array', items: { type: 'object' } },
    },
  },
  gc: {
    title: 'sbx gc report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'apply', 'candidates', 'results'],
    properties: {
      version: versionField,
      apply: { type: 'boolean' },
      candidates: { type: 'array', items: { type: 'object', required: ['id', 'reason'] } },
      results: { type: 'array', items: { type: 'object' } },
    },
  },
  volume: {
    title: 'sbx persistent volume report',
    type: 'object', additionalProperties: false, required: ['version', 'volumes'],
    properties: {
      version: versionField, removed: { type: 'string' },
      volumes: { type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['source', 'id', 'profile', 'lease', 'state'],
        properties: {
          source: { type: 'string' }, id: { type: 'string' }, profile: { type: ['string', 'null'] },
          lease: { type: ['string', 'null'] }, state: { enum: ['pending', 'retained', 'attached'] },
        },
      } },
    },
  },
  recipes: {
    title: 'sbx recipes report',
    type: 'object',
    required: ['version', 'recipes'],
    properties: {
      version: versionField,
      sources: { type: 'array', items: { type: 'string' } },
      recipes: { type: 'array', items: { type: 'object', required: ['image'] } },
      matches: { type: 'array', items: { type: 'object' } },
      matched: { type: 'array', items: { type: 'object' } },
    },
  },
  providersLs: {
    title: 'sbx providers ls report',
    type: 'object',
    required: ['version', 'ports', 'instances'],
    properties: {
      version: versionField,
      ports: { type: 'array', items: { type: 'object', required: ['port'] } },
      instances: { type: 'array', items: { type: 'object' } },
    },
  },
  providersTest: {
    title: 'sbx providers test report',
    type: 'object',
    required: ['version', 'results'],
    properties: {
      version: versionField,
      results: { type: 'array', items: { type: 'object', required: ['status'] } },
    },
  },
  configExplain: {
    title: 'sbx config explain report',
    type: 'object',
    required: ['version'],
    properties: {
      version: versionField,
    },
  },
  configRender: {
    title: 'sbx config render report',
    type: 'object',
    required: ['version', 'source', 'config'],
    properties: {
      version: versionField,
      source: { type: 'object' },
      config: { type: 'object' },
    },
  },
  plugin: {
    title: 'sbx plugin report',
    type: 'object',
    required: ['version'],
    properties: {
      version: versionField,
    },
  },
  spiStatus: {
    title: 'sbx spi status report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'spiHome', 'detectedHarnesses', 'contracts'],
    properties: {
      version: versionField,
      spiHome: { type: 'string' },
      detectedHarnesses: { type: 'array', items: { type: 'string' } },
      contracts: { type: 'array', items: { type: 'object', required: ['contract', 'role', 'enabled'] } },
    },
  },
  capabilities: {
    title: 'sbx capabilities report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'packageVersion', 'commands', 'features', 'runtimes', 'schemas'],
    properties: {
      version: versionField,
      packageVersion: { type: 'string' },
      commands: { type: 'array', items: { type: 'string' } },
      features: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } },
      runtimes: { type: 'array', items: { type: 'object', required: ['type', 'workloads', 'capabilities'] } },
      schemas: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
    },
  },
  extend: {
    title: 'sbx extend report',
    type: 'object',
    additionalProperties: false,
    required: ['version', 'id', 'generation', 'expiresAt'],
    properties: {
      version: versionField, id: { type: 'string' }, generation: { type: 'string' }, expiresAt: { type: ['number', 'null'] },
    },
  },
  genericJson: {
    title: 'sbx versioned JSON response',
    type: 'object',
    required: ['version'],
    properties: { version: versionField },
  },
});

type OutputKey = keyof typeof outputSchemas;
export interface Validation { readonly valid: boolean; readonly errors: string | null }
export interface OutputDescriptor {
  readonly key: OutputKey;
  readonly isText: boolean;
  readonly schema: SchemaObject;
  readonly promptSchema: SchemaObject;
  validate(candidate: unknown): Validation;
}
interface FormatOptions { readonly json?: boolean; readonly detect?: boolean }
const compiledValidators = new Map<OutputKey, ValidateFunction<unknown>>();

function validatorFor(key: OutputKey): ValidateFunction<unknown> {
  const existing = compiledValidators.get(key);
  if (existing) return existing;
  const compiled = ajv.compile<unknown>(outputSchemas[key]);
  compiledValidators.set(key, compiled);
  return compiled;
}

export function resolveCommandOutputSchema(commandName: string, positionals: readonly string[] = [],
  values: FormatOptions = {}): OutputDescriptor {
  let key: OutputKey = 'genericJson';
  if (commandName === 'help') key = values.json ? 'helpJson' : 'helpText';
  else if (commandName === 'plan' || commandName === 'validate') key = 'planReport';
  else if (commandName === 'detect') key = 'detect';
  else if (commandName === 'inventory') key = 'inventory';
  else if (commandName === 'doctor') key = 'doctor';
  else if (commandName === 'init') key = values.detect ? 'initDetected' : 'initPlain';
  else if (commandName === 'ls') key = 'ls';
  else if (commandName === 'status') key = 'status';
  else if (commandName === 'extend') key = 'extend';
  else if (commandName === 'check') key = 'check';
  else if (commandName === 'logs') key = 'logs';
  else if (commandName === 'down') key = 'down';
  else if (commandName === 'volume') key = 'volume';
  else if (commandName === 'gc') key = 'gc';
  else if (commandName === 'recipes') key = 'recipes';
  else if (commandName === 'providers') key = positionals[0] === 'test' ? 'providersTest' : 'providersLs';
  else if (commandName === 'config') key = positionals[0] === 'render' ? 'configRender' : 'configExplain';
  else if (commandName === 'plugin') key = 'plugin';
  else if (commandName === 'spi') key = 'spiStatus';
  else if (commandName === 'capabilities') key = 'capabilities';

  const schema = outputSchemas[key];
  const { issues: _issues, ...reportProperties } = planSchema.properties;
  const promptSchema = key === 'planReport'
    ? {
      title: planSchema.title,
      description: 'Redacted sbx plan report matching schema/plan-v1.json#/definitions/report',
      type: 'object',
      required: planSchema.required,
      properties: reportProperties,
    }
    : key === 'detect'
      ? {
        title: factsSchema.title,
        description: factsSchema.description,
        type: 'object',
        required: factsSchema.required,
        properties: factsSchema.properties,
      }
      : schema;

  const validate = validatorFor(key);
  return {
    key,
    isText: 'type' in schema && schema.type === 'string',
    schema,
    promptSchema,
    validate: (candidate) => ({
      valid: Boolean(validate(candidate)),
      errors: validate.errors ? ajv.errorsText(validate.errors) : null,
    }),
  };
}
