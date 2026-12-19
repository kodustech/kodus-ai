export class AzureLabelReadError extends Error {
    constructor() {
        super('Azure PR labels temporarily unavailable');
    }
}
