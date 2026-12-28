import { command, positional, option, flag, optional, number, boolean } from "cmd-ts";
import { format, subDays } from "date-fns";
import * as gh from "@action/core";
import { GhLogger, Logger, SimpleLogger } from "../misc/logger.ts";
import { DateType } from "../misc/argument/index.ts";
import Radios, { Radio } from "../radios.ts";
import ThrottledTaskRunner from "../misc/throttled_task_runner.ts";
import { parsePlayedSongs } from "../misc/parse_played_songs.ts";


const getDate = command({
    name: "get",
    args: {
        date: positional({
            type: DateType,
            displayName: "date",
            description: "for what date to get songs, if today is chosen it might give only partial results as songs still have to be played"
        }),
        fetchDelay: option({
            type: optional(number),
            long: "fetchDelay",
            short: "D",
            description: "delay in milliseconds between each fetch",
        }),
        requireAllStations: flag({
            type: boolean,
            long: "allStations",
            short: "S",
            description: "require all stations, erroring if not all succeeded"
        }),
        githubAction: flag({
            type: boolean,
            long: "gh-action",
            description: "enables github action related logs for setting results, logging, registering secrets and exporting variables across actions"
        }),
        getMultiple: flag({
            type: boolean,
            long: "multiple",
            short: "M",
            description: "gets songs for every day up to the given day until the max range, but only ones that are missing"
        }),
        getMultipleLimit: option({
            type: optional(number),
            long: "multiple-max",
            description: "amount of days to look into the past when the --multiple option is given, total should not be further than 30 days into the past as the sources don't store data for that long",
        }),
    },
    handler: args => {
        const logger = args.githubAction ? new GhLogger() : new SimpleLogger();

        const runner = new ThrottledTaskRunner(args.fetchDelay);

        let totalHandledRadioStations = 0,
            totalFailedToHandleRadioStations = 0;

        const totalGhSummaryRows: [string, string[][]][] = [];

        const dayCount = args.getMultiple ? args.getMultipleLimit ?? 7 : 1;


        for (const date of iterateDaysBackwards(args.date, dayCount)) {
            const dateString = format(date, "yyyy-MM-dd");
            runner.addTask(async () => {
                logger.group(`getting songs for ${dateString}`);
            }, 0);

            let handledRadioStations = 0,
                failedToHandleRadioStations = 0;

            const ghSummaryRows: string[][] = [];

            for (const radio of Radios) {
                const [func, ...rest] = fetchRadioStationFunc(radio, logger, date, !args.getMultiple);

                runner.addTask(async () => {
                    handledRadioStations ++;

                    logger.group(`handling ${radio.name}...`);

                    const [success, row] = await func();

                    if (!success) {
                        failedToHandleRadioStations ++;
                    }

                    ghSummaryRows.push([`${handledRadioStations}.`, ...row]);

                    logger.groupEnd();

                }, ...rest);
            }
            runner.addTask(async () => {
                logger.groupEnd();
                logger.info(`finished getting music played on ${Radios.length - failedToHandleRadioStations}/${Radios.length} radio stations on ${dateString} successfully!`);

                totalHandledRadioStations += handledRadioStations;
                totalFailedToHandleRadioStations += failedToHandleRadioStations;
                totalGhSummaryRows.push([dateString, ghSummaryRows]);

                if (failedToHandleRadioStations <= 0)
                    return;

                const title = "Failed to get songs for all radio stations";
                const msg = `failed to get songs for ${failedToHandleRadioStations} radio station(s)`;

                if (args.requireAllStations || failedToHandleRadioStations == Radios.length) {
                    logger.error(title, msg);
                } else {
                    logger.warn(title, msg);
                }
            }, 0);
        }
        const task: Promise<void> = runner.addTask(async () => {
            logger.info(`finished getting all ${Radios.length * dayCount - totalFailedToHandleRadioStations}/${Radios.length * dayCount} music records over ${dayCount} days successfully!`);

            if (args.githubAction) {
                gh.summary.addHeading("Results", 1);

                for (const [date, rows] of totalGhSummaryRows) {
                    gh.summary
                        .addHeading(date, 2)
                        .addTable([
                            ["#", "Result", "Radio", "Songs", "Message"],
                            ...rows
                        ]);
                }

                gh.summary.write();
            }

            if (totalFailedToHandleRadioStations <= 0)
                return;

            const title = "Failed to get songs for all records";
            const msg = `failed to get songs for ${totalFailedToHandleRadioStations} records`;

            if (args.requireAllStations || totalFailedToHandleRadioStations == Radios.length * dayCount) {
                logger.error(title, msg);
            } else {
                logger.warn(title, msg);
            }
        });
    }
});


function* iterateDaysBackwards(start: Date, maxDays: number): Generator<Date> {
    let current = start;

    yield current;
    for (let i = 1; i < maxDays; i++)
    {
        current = subDays(current, 1);

        yield current;
    }
}

function fetchRadioStationFunc(radio: Radio, logger: Logger, date: Date, overwrite: boolean = true): [() => Promise<[boolean, string[]]>, number?] {
    if (!radio.canBeFetched) {
        return [() => {
            logger.notice(`Skipped ${radio.name}`, `skipping over ${radio.name}, as fetching it has been disabled`);

            return Promise.resolve([true, ["ℹ️", radio.name, "-", "fetching for this station is disabled"]]);
        }, 0];
    }

    const dateString = format(date, "yyyy-MM-dd");

    const path = `./data/${radio.name}/${format(date, "yyyy/MM/dd")}`;
    const filePath = `${path}/raw.json`;

    if (!overwrite) {
        try {
            Deno.statSync(filePath);
            // no error, so it exists
            return [() => {
                logger.notice(`Skipped ${radio.name}`, `skipping over ${radio.name}, as it is already recorded`);

                return Promise.resolve([true, ["✅", radio.name, "-", "already fetched"]]);
            }, 0];

        } catch (e) {
            if (!(e instanceof Deno.errors.NotFound)) {
                return [() => {
                    logger.warn(`Failed to check destination path for ${radio.name}`, String(e));

                    return Promise.resolve([false, ["❌", radio.name, "-", `${e instanceof Error ? e.name : e}`]]);
                }, 0];
            }
        }

    }

    return [async () => {
        const sendBody = `rid=${radio.rid}&rs_id=${radio.rs_id ?? 0}&date=${dateString}&hash=${radio.hash ?? ''}`;

        const response = await fetch(`${radio.domain}/get-song`, {
            method: "POST",
            credentials: "include",
            headers: {
                "content-length": sendBody.length.toString(),
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",

                accept: "application/json, text/javascript, */*; q=0.01",

                "user-agent": "githubPipelineRunner",
                origin: "https://github.com/ketrab2004/radio-music-collector",
                referer: radio.domain,
                "x-requested-with": "XMLHttpRequest"
            },
            body: sendBody
        });
        const body = await response.text();
        const result = parsePlayedSongs(body);

        if (typeof result == "string") {
            const msg = `for ${radio.name} ${result}`;
            logger.warn(`Request for ${radio.name} failed`, msg);

            return [false, ["❌", radio.name, "-", msg]];
        }

        Deno.mkdirSync(path, { recursive: true });
        Deno.writeTextFileSync(filePath, body, { create: true });

        return [true, ["✅", radio.name, result.length.toString(), ""]];
    }];
}


export default getDate;
