export const isAvailable = false;

export class Zeroconf {
    scan(_type: string, _domain?: string) {}
    stop() {}
}

export default { isAvailable, Zeroconf };
