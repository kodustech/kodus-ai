/** Hands `content` to the browser as a file download named `filename`. */
export const downloadFile = (
    filename: string,
    content: string,
    type: string,
) => {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Revoked on the next tick: some browsers start reading the blob only
    // after the click handler returns.
    setTimeout(() => URL.revokeObjectURL(url), 0);
};
