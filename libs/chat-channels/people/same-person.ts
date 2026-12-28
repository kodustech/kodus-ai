/** What a member is called in Kodus. */
export interface MemberName {
    name?: string;
    email: string;
}

/** What an account is called on its platform. */
export interface AccountName {
    name: string;
    /** The name they are mentioned by, when it is another one. */
    handle?: string;
}

const normalized = (text = '') =>
    text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const plain = (text?: string) =>
    normalized(text).replace(/[^\p{L}\p{N}]/gu, '');
const wordsOf = (text?: string) =>
    normalized(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);

/** A last name shorter than this says little about who someone is. */
const TELLING_LAST_NAME = 6;

/** What to look for: how people usually begin their name in a chat. */
export const firstNameOf = ({ name, email }: MemberName): string =>
    wordsOf(name?.includes('@') ? '' : name)[0] ??
    wordsOf(email.split('@')[0])[0] ??
    '';

/**
 * Whether the names suggest it is the same person. Never enough to act on:
 * someone has to confirm it.
 */
export function mayBeSamePerson(
    member: MemberName,
    account: AccountName,
): boolean {
    const accountNames = [account.name, account.handle]
        .map(plain)
        .filter(Boolean);
    return [member.name?.split('@')[0], member.email.split('@')[0]].some(
        (text) => {
            const words = wordsOf(text);
            const [first, last] = [words[0], words.at(-1)];
            if (!first) return false;
            return accountNames.some(
                (name) =>
                    name === words.join('') ||
                    (words.length > 1 &&
                        ((first.length > 2 &&
                            last.length > 2 &&
                            name.includes(first) &&
                            name.includes(last)) ||
                            (last.length >= TELLING_LAST_NAME &&
                                name === last))),
            );
        },
    );
}
