import { endpointOf, endpointsByModel } from './model-endpoint';

describe('endpointOf', () => {
    it.each([
        ['anthropic', undefined, 'direct'],
        ['openai_compatible', 'https://api.deepseek.com/v1', 'direct'],
        ['openai_compatible', 'https://litellm.example.com', 'gateway'],
        // A look-alike host is not the maker's.
        ['openai_compatible', 'https://notopenai.com/v1', 'gateway'],
        ['openai_compatible', undefined, 'gateway'],
        ['openai_compatible', 'not a url', 'gateway'],
        ['zai', 'https://api.z.ai/api/anthropic', 'direct'],
        ['open_router', undefined, { seller: 'openrouter' }],
        // The address it is sent to says who bills it, not the provider name.
        ['open_router', 'https://llm.example.com/v1', 'gateway'],
        ['novita', undefined, { seller: 'novita-ai' }],
        [
            'openai_compatible',
            'https://api.fireworks.ai/inference/v1',
            { seller: 'fireworks-ai' },
        ],
        [
            'openai_compatible',
            'https://opencode.ai/zen/go/v1',
            { seller: 'opencode-go' },
        ],
        [
            'openai_compatible',
            'https://opencode.ai/zen/v1',
            { seller: 'opencode' },
        ],
    ])('%s at %s is %j', (provider, baseURL, expected) => {
        expect(endpointOf({ provider, baseURL })).toEqual(expected);
    });
});

it('lists only the models not billed by their own provider; one on two connections has no single price', () => {
    expect(
        endpointsByModel({
            version: 2,
            credentials: [
                { id: 'a', provider: 'anthropic' },
                {
                    id: 'g',
                    provider: 'openai_compatible',
                    settings: { baseURL: 'https://llm.example.com' },
                },
                { id: 'o', provider: 'open_router' },
                { id: 'k', provider: 'kodus' },
            ],
            models: [
                { id: '1', credentialId: 'a', model: 'claude-x' },
                { id: '2', credentialId: 'g', model: 'glm-x' },
                { id: '3', credentialId: 'g', model: 'both' },
                { id: '4', credentialId: 'a', model: 'both' },
                { id: '5', credentialId: 'k', model: 'kodus-x' },
                { id: '6', credentialId: 'o', model: 'z/glm-x' },
                { id: '7', credentialId: 'o', model: 'both-sold' },
                { id: '8', credentialId: 'a', model: 'both-sold' },
            ],
        } as any),
    ).toEqual({
        'glm-x': 'gateway',
        'both': 'gateway',
        'z/glm-x': { seller: 'openrouter' },
        'both-sold': 'gateway',
    });
    expect(endpointsByModel(null)).toEqual({});
});
