"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Calendar } from "@components/ui/calendar";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import { Separator } from "@components/ui/separator";
import { formatDate, parseISO, subMonths, subWeeks } from "date-fns";
import { enUS } from "date-fns/locale";
import { CalendarIcon } from "lucide-react";
import { type PropsRange } from "react-day-picker";

type Props = Omit<PropsRange, "mode"> & {
    onDateRangeChange: (range: { from: string; to: string }) => void;
    initialRange?: { from: string; to: string };
};

type DateRangeString = { from: string; to: string };

const dateToString = (date: Date) => formatDate(date, "yyyy-MM-dd");
const stringToDate = (date: string) => new Date(parseISO(date));

const presets = [
    { label: "Today", from: (today: Date) => today },
    { label: "Last week", from: (today: Date) => subWeeks(today, 1) },
    { label: "Last 2 weeks", from: (today: Date) => subWeeks(today, 2) },
    { label: "Last month", from: (today: Date) => subMonths(today, 1) },
    { label: "Last 3 months", from: (today: Date) => subMonths(today, 3) },
];
type Preset = (typeof presets)[number];

const presetRange = (preset: Preset, today: Date): DateRangeString => ({
    from: dateToString(preset.from(today)),
    to: dateToString(today),
});

export const DateRangeFilter = ({
    onDateRangeChange,
    initialRange,
    ...props
}: Props) => {
    const [selectedRange, setSelectedRange] = useState<DateRangeString | null>(
        () => {
            if (initialRange) {
                return initialRange;
            }
            return null;
        },
    );

    // State, not `new Date()` in the render: the React Compiler would keep the
    // first value, and the tab may stay open past midnight.
    const [today, setToday] = useState(() => new Date());

    const isSelected = (preset: Preset) => {
        const range = presetRange(preset, today);
        return (
            selectedRange?.from === range.from && selectedRange.to === range.to
        );
    };
    const label = presets.find(isSelected)?.label;

    const from = selectedRange
        ? formatDate(parseISO(selectedRange.from), "dd/LLL/y", {
              locale: enUS,
          })
        : "";
    const to = selectedRange
        ? formatDate(parseISO(selectedRange.to), "dd/LLL/y", {
              locale: enUS,
          })
        : "";

    const handleRangeChange = (range: DateRangeString) => {
        setSelectedRange(range);
        onDateRangeChange(range);
    };

    return (
        <Popover onOpenChange={(open) => open && setToday(new Date())}>
            <PopoverTrigger asChild>
                <Button
                    size="md"
                    variant="helper"
                    leftIcon={<CalendarIcon />}
                    className="w-68 justify-start">
                    {label ? (
                        label
                    ) : (
                        <span className="flex items-center gap-1 font-semibold">
                            {selectedRange?.from ? (
                                selectedRange.to ? (
                                    <>
                                        {from}
                                        <span className="text-text-secondary">
                                            -
                                        </span>
                                        {to}
                                    </>
                                ) : (
                                    from
                                )
                            ) : (
                                <span className="text-text-secondary">
                                    Select date range
                                </span>
                            )}
                        </span>
                    )}
                </Button>
            </PopoverTrigger>

            <PopoverContent
                align="end"
                className="flex max-h-[var(--radix-popover-content-available-height)] w-68 flex-col items-center px-0 py-0">
                <Calendar
                    {...props}
                    mode="range"
                    disabled={{ after: today }}
                    selected={{
                        from: selectedRange?.from
                            ? stringToDate(selectedRange.from)
                            : undefined,
                        to: selectedRange?.to
                            ? stringToDate(selectedRange.to)
                            : undefined,
                    }}
                    max={31 * 3} // 3 months max range (considering 31 days per month)
                    onSelect={(d) => {
                        const fallback = dateToString(new Date());
                        const range = {
                            from: d?.from ? dateToString(d?.from) : fallback,
                            to: d?.to
                                ? dateToString(d?.to)
                                : d?.from
                                  ? dateToString(d.from)
                                  : fallback,
                        };

                        handleRangeChange(range);
                    }}
                />

                <Separator className="mb-3" />

                <div className="grid grid-cols-2 gap-1 px-3 pb-4">
                    {presets.map((preset) => (
                        <Button
                            key={preset.label}
                            size="xs"
                            className="w-full"
                            variant={
                                isSelected(preset) ? "primary-dark" : "helper"
                            }
                            onClick={() => {
                                const now = new Date();
                                setToday(now);
                                handleRangeChange(presetRange(preset, now));
                            }}>
                            {preset.label}
                        </Button>
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
};
