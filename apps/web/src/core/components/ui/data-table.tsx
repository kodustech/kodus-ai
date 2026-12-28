"use client";

import { useState } from "react";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import {
    sortFn_alphanumeric as alphanumericSortFn,
    columnFilteringFeature,
    columnResizingFeature,
    columnSizingFeature,
    columnVisibilityFeature,
    createFilteredRowModel,
    createPaginatedRowModel,
    createSortedRowModel,
    sortFn_datetime as datetimeSortFn,
    flexRender,
    globalFilteringFeature,
    filterFn_includesString as includesStringFilterFn,
    metaHelper,
    rowPaginationFeature,
    rowSelectionFeature,
    rowSortingFeature,
    Subscribe,
    tableFeatures,
    sortFn_text as textSortFn,
    useTable,
    type CellData,
    type Column,
    type ColumnDef,
    type RowData,
    type SortingState,
    type SubscribeSource,
    type TableFeatures,
    type TableOptions,
} from "@tanstack/react-table";
import {
    ArrowDown,
    ArrowUp,
    ChevronLeft,
    ChevronRight,
    ChevronsUpDown,
    Search,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { Spinner } from "./spinner";

const SELECTABLE_COLUMN_ID = "#select";

/** Column `meta` the shared table reads. */
export type DataTableColumnMeta = {
    align?: "left" | "center" | "right";
};

/** Table `meta` the shared table reads. */
export type DataTableMeta = {
    /** Row id highlighted as the one open in a side panel. */
    peek?: string;
};

/**
 * Everything the shared table can do: v9 only installs the APIs of the
 * features registered here. `sortFns` holds the built-ins the `"auto"` sort
 * picks from and `filterFns` the global search's `includesString`.
 */
export const dataTableFeatures = tableFeatures({
    columnFilteringFeature,
    globalFilteringFeature,
    rowSortingFeature,
    rowPaginationFeature,
    rowSelectionFeature,
    columnVisibilityFeature,
    columnSizingFeature,
    columnResizingFeature,
    filteredRowModel: createFilteredRowModel(),
    sortedRowModel: createSortedRowModel(),
    paginatedRowModel: createPaginatedRowModel(),
    filterFns: { includesString: includesStringFilterFn },
    sortFns: {
        alphanumeric: alphanumericSortFn,
        datetime: datetimeSortFn,
        text: textSortFn,
    },
    tableMeta: metaHelper<DataTableMeta>(),
    columnMeta: metaHelper<DataTableColumnMeta>(),
});

export type DataTableFeatures = typeof dataTableFeatures;

export type DataTableColumnDef<
    TData extends RowData,
    TValue = unknown,
> = ColumnDef<DataTableFeatures, TData, TValue>;

type DataTableOptions<TData extends RowData> = TableOptions<
    DataTableFeatures,
    TData
>;

/**
 * v8 only searched a column when the first row's value was a string or a
 * number; v9 searches every accessor column. Keep the v8 rule so objects
 * (e.g. `[object Object]`) never match a search.
 */
const canGlobalFilterColumn = <
    TFeatures extends TableFeatures,
    TData extends RowData,
    TValue extends CellData,
>(
    column: Column<TFeatures, TData, TValue>,
) => {
    const value = column.table
        .getCoreRowModel()
        .flatRows[0]?.getValue(column.id);
    return typeof value === "string" || typeof value === "number";
};

const LoadingRow = ({ columnsQuantity }: { columnsQuantity: number }) => (
    <TableRow className="hover:bg-transparent">
        <TableCell colSpan={columnsQuantity} align="center">
            <Spinner className="size-7" />
        </TableCell>
    </TableRow>
);

export function DataTable<TData extends RowData>({
    loading,
    EmptyComponent = "No results found.",
    onRowClick,
    searchable,
    searchPlaceholder = "Search…",
    searchValue,
    onSearchChange,
    pageSize,
    ...tableProps
}: Omit<DataTableOptions<TData>, "data" | "columns" | "features"> &
    Required<Pick<DataTableOptions<TData>, "data" | "columns">> & {
        EmptyComponent?: React.ReactNode;
        loading?: true | "bottom" | false;
        /** Optional: makes rows clickable (whole-row), receives the row data. */
        onRowClick?: (row: TData) => void;
        /** Show a global search box that filters across all columns. */
        searchable?: boolean;
        searchPlaceholder?: string;
        /** Enable client-side pagination at this page size. */
        pageSize?: number;
    } & (
        | { searchValue?: undefined; onSearchChange?: undefined }
        | {
              /**
               * Controlled search value. When provided, the caller owns the
               * search state (e.g. to mirror it into the URL) and the
               * matching `onSearchChange` handler is required — the union
               * prevents passing one without the other.
               */
              searchValue: string;
              onSearchChange: (value: string) => void;
          }
    )) {
    const [internalFilter, setInternalFilter] = useState("");
    const controlledSearch = searchValue !== undefined;
    const globalFilter = controlledSearch ? searchValue : internalFilter;
    const setGlobalFilter = (updater: string | ((prev: string) => string)) => {
        const next =
            typeof updater === "function" ? updater(globalFilter) : updater;
        (controlledSearch ? onSearchChange! : setInternalFilter)(next);
    };
    const enablePagination = typeof pageSize === "number";

    const table = useTable({
        features: dataTableFeatures,
        globalFilterFn: "includesString",
        getColumnCanGlobalFilter: canGlobalFilterColumn,
        columnResizeMode: "onChange",
        enableColumnResizing: false,
        // The paginated row model is always registered; without a page size
        // the table shows every row, as v8 did without a pagination model.
        manualPagination: !enablePagination,
        ...(enablePagination && {
            initialState: { pagination: { pageIndex: 0, pageSize } },
        }),
        ...(searchable && {
            state: { globalFilter },
            onGlobalFilterChange: setGlobalFilter,
        }),
        ...tableProps,
    });

    const filteredCount =
        tableProps.manualPagination && tableProps.rowCount != null
            ? tableProps.rowCount
            : table.getFilteredRowModel().rows.length;

    const tableEl = (
        <Table>
            <TableHeader>
                {table.getHeaderGroups().map((headerGroup) => (
                    <TableRow key={headerGroup.id}>
                        {headerGroup.headers.map((header) => {
                            return (
                                <TableHead
                                    key={header.id}
                                    align={header.column.columnDef.meta?.align}
                                    style={{
                                        maxWidth: header.column.getSize(),
                                    }}>
                                    {header.isPlaceholder
                                        ? null
                                        : flexRender(
                                              header.column.columnDef.header,
                                              header.getContext(),
                                          )}

                                    {header.column.getCanResize() && (
                                        <div
                                            onMouseDown={header.getResizeHandler()}
                                            onTouchStart={header.getResizeHandler()}
                                            className={cn(
                                                "bg-card-lv2 absolute inset-y-0 right-0 w-0.5 cursor-col-resize touch-none select-none",
                                                header.column.getIsResizing() &&
                                                    "bg-card-lv3",
                                            )}
                                        />
                                    )}
                                </TableHead>
                            );
                        })}
                    </TableRow>
                ))}
            </TableHeader>

            <TableBody>
                {loading === true ? (
                    <LoadingRow columnsQuantity={tableProps.columns.length} />
                ) : (
                    <>
                        {!table.getRowModel().rows.length ? (
                            <TableRow className="hover:bg-transparent">
                                <TableCell colSpan={tableProps.columns.length}>
                                    {EmptyComponent}
                                </TableCell>
                            </TableRow>
                        ) : (
                            <>
                                {table.getRowModel().rows.map((row) => (
                                    <TableRow
                                        key={row.id}
                                        onClick={
                                            onRowClick
                                                ? () => onRowClick(row.original)
                                                : undefined
                                        }
                                        // A clickable row is an interactive
                                        // control, so it has to be reachable and
                                        // operable without a mouse: the surfaces
                                        // that use this (repository and rule
                                        // health) tell the user to click a row,
                                        // and that instruction has to hold for
                                        // keyboard and screen-reader users too.
                                        // Space is prevented on keydown so the
                                        // page does not scroll before acting.
                                        role={onRowClick ? "button" : undefined}
                                        tabIndex={onRowClick ? 0 : undefined}
                                        onKeyDown={
                                            onRowClick
                                                ? (event) => {
                                                      if (
                                                          event.key !==
                                                              "Enter" &&
                                                          event.key !== " "
                                                      ) {
                                                          return;
                                                      }
                                                      event.preventDefault();
                                                      onRowClick(row.original);
                                                  }
                                                : undefined
                                        }
                                        className={
                                            onRowClick
                                                ? "hover:bg-card-lv2 focus-visible:ring-ring cursor-pointer focus-visible:ring-2 focus-visible:outline-none"
                                                : undefined
                                        }
                                        data-peek={
                                            table.options.meta?.peek === row.id
                                                ? ""
                                                : undefined
                                        }
                                        data-selected={
                                            row.getIsSelected() ? "" : undefined
                                        }>
                                        {row.getVisibleCells().map((cell) => (
                                            <TableCell
                                                key={cell.id}
                                                align={
                                                    cell.column.columnDef.meta
                                                        ?.align
                                                }
                                                style={{
                                                    width: cell.column.getSize(),
                                                }}>
                                                {flexRender(
                                                    cell.column.columnDef.cell,
                                                    cell.getContext(),
                                                )}
                                            </TableCell>
                                        ))}
                                    </TableRow>
                                ))}

                                {loading === "bottom" && (
                                    <LoadingRow
                                        columnsQuantity={
                                            tableProps.columns.length
                                        }
                                    />
                                )}
                            </>
                        )}
                    </>
                )}
            </TableBody>
        </Table>
    );

    if (!searchable && !enablePagination) return tableEl;

    const pageIndex = table.state.pagination.pageIndex;
    const pageCount = table.getPageCount();

    return (
        <div className="flex flex-col gap-3">
            {searchable && (
                <div className="bg-card-lv2 border-card-lv3 flex items-center gap-2 rounded-md border px-3 py-2">
                    <Search className="text-text-tertiary size-3.5 shrink-0" />
                    <input
                        type="search"
                        value={globalFilter}
                        onChange={(e) => setGlobalFilter(e.target.value)}
                        placeholder={searchPlaceholder}
                        className="text-text-secondary placeholder:text-text-tertiary w-full bg-transparent text-xs outline-none"
                    />
                    {globalFilter.trim() && (
                        <span className="text-text-tertiary text-xs whitespace-nowrap">
                            {filteredCount} of {tableProps.data.length}
                        </span>
                    )}
                </div>
            )}

            {tableEl}

            {enablePagination && pageCount > 1 && (
                <div
                    data-slot="pagination"
                    className="text-text-tertiary flex items-center justify-between text-xs">
                    <span>
                        Page {pageIndex + 1} of {pageCount} · {filteredCount}{" "}
                        rows
                    </span>
                    <div className="flex gap-2">
                        <Button
                            size="xs"
                            variant="helper"
                            leftIcon={<ChevronLeft />}
                            disabled={!table.getCanPreviousPage()}
                            onClick={() => table.previousPage()}>
                            Prev
                        </Button>
                        <Button
                            size="xs"
                            variant="helper"
                            rightIcon={<ChevronRight />}
                            disabled={!table.getCanNextPage()}
                            onClick={() => table.nextPage()}>
                            Next
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}

/** The sorting APIs the header uses; any table with `rowSortingFeature` has them. */
type SortableColumn = Pick<
    Column<{ rowSortingFeature: typeof rowSortingFeature }, any, any>,
    "getCanSort" | "getIsSorted" | "toggleSorting"
> & {
    /** Only the sorting atom, so any feature set's table is accepted. */
    table: { atoms: { sorting: SubscribeSource<SortingState> } };
};

export function DataTableColumnHeader({
    column,
    title,
    className,
}: React.HTMLAttributes<HTMLDivElement> & {
    title: string;
    column: SortableColumn;
}) {
    if (!column.getCanSort()) {
        return (
            <div className={cn(className, "text-text-tertiary")}>{title}</div>
        );
    }

    // `column` keeps its identity across sorting changes, so the React
    // Compiler caches anything derived from `column.getIsSorted()` and the
    // arrow goes stale. Subscribing to the sorting atom inside this component
    // is the TanStack Table v9 fix (docs: framework/react/guide/react-compiler).
    return (
        <Subscribe
            source={column.table.atoms.sorting}
            selector={() => column.getIsSorted()}>
            {(sorted) => (
                <div className={cn("flex items-center gap-2", className)}>
                    <Button
                        size="sm"
                        variant="cancel"
                        className="px-0"
                        onClick={() => column.toggleSorting()}
                        rightIcon={
                            sorted === "desc" ? (
                                <ArrowDown />
                            ) : sorted === "asc" ? (
                                <ArrowUp />
                            ) : (
                                <ChevronsUpDown />
                            )
                        }>
                        {title}
                    </Button>
                </div>
            )}
        </Subscribe>
    );
}

export const getSelectableColumn = <
    T extends RowData,
>(): DataTableColumnDef<T> => ({
    id: SELECTABLE_COLUMN_ID,
    enableHiding: false,
    size: 40,
    enableSorting: false,
    enableResizing: false,
    header: ({ table }) => (
        <div
            className="absolute inset-0 flex items-center justify-center"
            onClick={() => table.toggleAllPageRowsSelected()}>
            <Checkbox
                className="size-5"
                onChange={() => table.toggleAllPageRowsSelected()}
                checked={
                    table.getIsAllPageRowsSelected() ||
                    (table.getIsSomePageRowsSelected() && "indeterminate")
                }
            />
        </div>
    ),
    cell: ({ row }) => (
        <div
            onClick={() => row.toggleSelected()}
            className={cn(
                "absolute inset-0 flex items-center justify-center",
                !row.getCanSelect() && "pointer-events-none",
            )}>
            <Checkbox
                className="size-5"
                checked={row.getIsSelected()}
                disabled={!row.getCanSelect()}
                onChange={() => row.toggleSelected()}
            />
        </div>
    ),
});
