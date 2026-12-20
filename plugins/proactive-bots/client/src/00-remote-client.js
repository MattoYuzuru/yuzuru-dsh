    /* DSH_REMOTE_CLIENT */
    // Generated for @local/dsh-proactive-bots (localProactiveBots/follow).
    function followEvents(ctx, sinks) {
      // @deepseek-ai/dsh-typert-protocol/remote-info (MIT, DeepSeek)
      /** Lazy assembly of generated Remote definitions using caller-supplied Zod; no runtime imports. */
      function createTypertRemoteInfo(spec, zod) {
          return new RemoteInfo(spec, zod);
      }
      class RemoteInfo {
          spec;
          zod;
          index;
          constructor(spec, zod) {
              this.spec = spec;
              this.zod = zod;
          }
          get package() { return this.spec.package; }
          get descriptors() { return this.resolve().descriptors; }
          get methods() { return this.resolve().methods; }
          resolve() {
              if (this.index !== undefined)
                  return this.index;
              const zod = this.zod;
              const descriptors = [];
              const methods = Object.create(null);
              for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
                  const separator = endpoint.indexOf('/');
                  const namespace = endpoint.slice(0, separator);
                  const method = endpoint.slice(separator + 1);
                  const parameters = definition.parameters.map(parameter => ({ ...parameter, wire: parameter.wire ?? parameter.name }));
                  const descriptor = {
                      ...definition,
                      id: `${this.spec.package}#${endpoint}`,
                      namespace,
                      method,
                      parameters,
                      result: definition.result.description === undefined ? definition.result : new ResultValue(definition.result),
                  };
                  if (definition.invocation.kind === 'direct') {
                      const inputs = [];
                      const direct = Object.assign(descriptor, {
                          input(options) {
                              const strict = options?.strict === true;
                              return inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zod);
                          },
                          invoke(remote, input, signal) {
                              const named = input;
                              const values = parameters.map(parameter => named[parameter.wire]);
                              if (definition.cancellation !== undefined)
                                  values.push(signal);
                              const receiver = Reflect.get(remote, namespace);
                              const call = Reflect.get(receiver, method);
                              return call.apply(receiver, values);
                          },
                      });
                      methods[endpoint] = direct;
                  }
                  descriptors.push(descriptor);
              }
              return this.index = { descriptors, methods };
          }
      }
      function isTypertRemoteMethod(descriptor) {
          return descriptor.invocation.kind === 'direct' && descriptor.result.mode === 'strict'
              && 'input' in descriptor && typeof descriptor.input === 'function'
              && 'invoke' in descriptor && typeof descriptor.invoke === 'function';
      }
      function optional(parameter) {
          return parameter.source === 'json' && parameter.acceptsUndefined === true;
      }
      class NamedInput {
          parameters;
          strict;
          zod;
          schema;
          projection;
          constructor(parameters, strict, zod) {
              this.parameters = parameters;
              this.strict = strict;
              this.zod = zod;
          }
          codec(parameter) {
              return this.strict ? parameter.strictCodec : parameter.codec;
          }
          create = () => this.schema ??= this.zod.strictObject(Object.fromEntries(this.parameters.map((parameter) => {
              const value = this.codec(parameter).create();
              return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()];
          })));
          get jsonSchema() { return this.project().jsonSchema; }
          get jsonSchemaError() { return this.project().jsonSchemaError; }
          project() {
              if (this.projection !== undefined)
                  return this.projection;
              const unavailable = this.parameters.find(parameter => this.codec(parameter).jsonSchema === undefined);
              if (unavailable !== undefined) {
                  return this.projection = { jsonSchemaError: this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}` };
              }
              return this.projection = {
                  jsonSchema: {
                      type: 'object',
                      properties: Object.fromEntries(this.parameters.map(parameter => [parameter.wire, {
                              ...this.codec(parameter).jsonSchema,
                              ...(parameter.description === undefined ? {} : { description: parameter.description }),
                          }])),
                      required: this.parameters.filter(parameter => !optional(parameter)).map(parameter => parameter.wire),
                      additionalProperties: false,
                  },
              };
          }
      }
      class ResultValue {
          spec;
          projection;
          constructor(spec) {
              this.spec = spec;
          }
          get mode() { return this.spec.mode; }
          get typeSymbol() { return this.spec.typeSymbol; }
          get create() { return this.spec.create; }
          get decode() { return this.spec.decode; }
          get encode() { return this.spec.encode; }
          get description() { return this.spec.description; }
          get jsonSchemaError() { return this.spec.jsonSchemaError; }
          get jsonSchema() {
              if (this.projection === undefined) {
                  const schema = this.spec.jsonSchema;
                  this.projection = { value: schema === undefined ? undefined : { ...schema, description: this.spec.description } };
              }
              return this.projection.value;
          }
      }

      // The same zero-argument stream contract is used by the Loader and by the browser.
      function contribution(createTypertRemoteInfo, z, pkg, name) {
        const frame = z.strictObject({
          id: z.number().int().nonnegative(),
          type: z.string().min(1).max(128),
          payload: z.record(z.string(), z.json()),
        });
        return createTypertRemoteInfo({
          package: pkg,
          methods: {
            [name + '/follow']: {
              service: name,
              description: 'Stream live Proactive Bots fleet updates, approvals, deliveries, kill-switch, cloud sync, and voice call frames.',
              mode: 'stream',
              invocation: { kind: 'direct' },
              parameters: [],
              cancellation: { parameter: 'signal' },
              result: { mode: 'strict', typeSymbol: pkg + '#Frame', create: () => frame },
              sourceLocation: { file: 'core/transport/follow.js', line: 1, column: 1 },
            },
          },
        }, z);
      }

      function startRemote(ctx, sinks, info, gateway, name) {
        const { RemoteSnapshotStream, RemoteStreamCarrierError } = gateway;
        let disposed = false, consumer, release;
        async function mount() {
          release = await ctx.remote.$mount(info);
          if (disposed) return;
          const service = ctx.get('remote.' + name);
          if (!service) throw new Error(name + ' remote unavailable');
          const codec = info.descriptors[0].result.create();
          const stream = ctx.remote.$stream({
            name,
            async *open(signal) {
              try {
                for await (const frame of service.follow(signal)) yield codec.parse(frame);
              } catch (error) {
                if (['gateway/definition-unavailable', 'gateway/invocation-unavailable', 'gateway/service-unavailable'].includes(error?.code))
                  throw new RemoteStreamCarrierError(name + ' reloading', { cause: error });
                throw error;
              }
            },
            ended: () => new RemoteStreamCarrierError(name + ' generation ended'),
          });
          consumer = new RemoteSnapshotStream(stream, {
            name,
            isSnapshot: frame => frame.type === 'baseline',
            replace: frame => { if (!disposed) sinks.baseline(frame); },
            update: frame => { if (!disposed) sinks.update(frame); },
            failed: error => { if (!disposed) sinks.failed(error); },
          });
          consumer.start();
        }
        const ready = mount().catch(error => { if (!disposed) sinks.failed(error); });
        let closing;
        return () => {
          disposed = true;
          return closing ??= ready.then(async () => {
            try { await consumer?.dispose(); } finally { await release?.(); }
          });
        };
      }

      const info = contribution(createTypertRemoteInfo, require('zod').z, '@local/dsh-proactive-bots', 'localProactiveBots');
      return startRemote(ctx, sinks, info, require('@deepseek-ai/dsh-api-gateway/client'), 'localProactiveBots');
    }
    /* END_DSH_REMOTE_CLIENT */
