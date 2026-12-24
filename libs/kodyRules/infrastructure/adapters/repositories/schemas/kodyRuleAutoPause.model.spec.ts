import { KodyRuleAutoPauseSchema } from './kodyRuleAutoPause.model';

describe('KodyRuleAutoPauseSchema', () => {
    it('lives in the kodyRuleAutoPauses collection and keeps records forever', () => {
        expect(KodyRuleAutoPauseSchema.get('collection')).toBe(
            'kodyRuleAutoPauses',
        );
        const ttl = KodyRuleAutoPauseSchema.indexes().find(
            ([, options]) => options?.expireAfterSeconds !== undefined,
        );
        expect(ttl).toBeUndefined();
    });
});
