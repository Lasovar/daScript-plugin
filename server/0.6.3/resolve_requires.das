options gen2
options multiple_contexts
options no_aot

// Asks a .das_project which require names it can resolve.
// The project is compiled with an additional function which calls its module_get.
// Input: one name per line. Output: name \t module name \t file name

require daslib/ast
require daslib/rtti
require daslib/fio
require daslib/strings_boost
require daslib/debugger

let PROBE = "lsp_resolve_require_probe"

def arg_value(args : array<string>; name : string) : string {
    for (i in range(length(args) - 1)) {
        if (args[i] == name) {
            return args[i + 1]
        }
    }
    return ""
}

def read_text(name : string) : string {
    var res = ""
    fopen(name, "rb") $(f) {
        if (f != null) {
            res = fread(f)
        }
    }
    return res
}

def probe_source(project : string) : string {
    let allowed = project |> find("def module_allowed(") >= 0 ? "module_allowed(r._0, from)" : "true"
    // the text is valid in both gen1 and gen2
    return "{project}\n\n[export]\ndef {PROBE}(req, from : string; var res : string?) \{\n    let r = module_get(req, from);\n    unsafe \{ *res = {allowed} ? \"\{r._0\}\\t\{r._1\}\" : \"\"; \}\n\}\n"
}

[export]
def main() : int {
    let args <- get_command_line_arguments()
    let projectFile = args |> arg_value("--project-file")
    let from = args |> arg_value("--from")
    let names <- read_text(args |> arg_value("--names")) |> split("\n")
    let resultFile = args |> arg_value("--result")
    var output : array<string>
    var ok = false
    var inscope access <- make_file_access("")
    access |> set_file_source(projectFile, probe_source(read_text(projectFile)))
    using() $(var mg : ModuleGroup) {
        using() $(var cop : CodeOfPolicies) {
            cop.threadlock_context = true
            compile_file(projectFile, access, unsafe(addr(mg)), cop) $(compiled; program; issues) {
                if (!compiled) {
                    print("failed to compile {projectFile}\n{issues}\n")
                    return
                }
                simulate(program) $(simulated; ctx; errors) {
                    if (!simulated) {
                        print("failed to simulate {projectFile}\n{errors}\n")
                        return
                    }
                    let root = dir_name(projectFile)
                    unsafe {
                        var pakRoot = reinterpret<string?>(get_context_global_variable(ctx, "DAS_PAK_ROOT"))
                        if (pakRoot != null) {
                            *pakRoot = "{root}/"
                        }
                    }
                    ok = true
                    for (name in names) {
                        if (empty(name)) {
                            continue
                        }
                        var res = ""
                        try {
                            unsafe(invoke_in_context(ctx, PROBE, name, from, unsafe(addr(res))))
                            if (!empty(res)) {
                                output |> push("{name}\t{res}")
                            }
                        } recover {
                            pass // the project can panic on unknown names
                        }
                    }
                }
            }
        }
    }
    if (!ok) {
        return 1
    }
    fopen(resultFile, "wb") $(f) {
        if (f != null) {
            fwrite(f, join(output, "\n"))
        }
    }
    return 0
}
