/** The durable clock a Step waits on before its next ask for what the forge has not confirmed; `wait` counts from 1. */
export const unconfirmedClockName = (step: string, wait: number) => `${step}/unconfirmed/${wait}`

const unconfirmedClock = /^(.+)\/unconfirmed\/\d+$/u

/** The Step an unconfirmed clock holds, or undefined for any other clock. */
export const unconfirmedStepOf = (clock: string) => unconfirmedClock.exec(clock)?.[1]
