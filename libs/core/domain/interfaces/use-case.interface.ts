/**
 * A use case. Without type arguments it accepts any `execute` signature; with
 * them (`IUseCase<Input, Output>`) `execute` takes that one input and resolves
 * to that output.
 */
export interface IUseCase<TInput = never, TOutput = unknown> {
    execute(
        ...params: [TInput] extends [never] ? unknown[] : [input: TInput]
    ): Promise<TOutput>;
}
