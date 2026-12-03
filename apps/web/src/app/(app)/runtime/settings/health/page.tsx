import { redirect } from "next/navigation";

export default function RuntimeHealthRoute() {
    redirect("/runtime/settings");
}
