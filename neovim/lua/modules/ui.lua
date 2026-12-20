local setup_diffview = function()
    local actions = require('diffview.actions')

    require('diffview').setup({
        diff_binaries = false, -- Show diffs for binaries
        enhanced_diff_hl = false, -- See ':h diffview-config-enhanced_diff_hl'
        git_cmd = {'git'}, -- The git executable followed by default args.
        use_icons = false, -- Requires nvim-web-devicons
        icons = { -- Only applies when use_icons is true.
            folder_closed = '',
            folder_open = ''
        },
        signs = {fold_closed = '', fold_open = '', done = '✓'},
        view = {
            -- Configure the layout and behavior of different types of views.
            -- Available layouts: 
            --  'diff1_plain'
            --    |'diff2_horizontal'
            --    |'diff2_vertical'
            --    |'diff3_horizontal'
            --    |'diff3_vertical'
            --    |'diff3_mixed'
            --    |'diff4_mixed'
            -- For more info, see ':h diffview-config-view.x.layout'.
            default = {
                -- Config for changed files, and staged files in diff views.
                layout = 'diff2_horizontal'
            },
            merge_tool = {
                -- Config for conflicted files in diff views during a merge or rebase.
                layout = 'diff3_mixed',
                disable_diagnostics = true -- Temporarily disable diagnostics for conflict buffers while in the view.
            },
            file_history = {
                -- Config for changed files in file history views.
                layout = 'diff2_horizontal'
            }
        },
        file_panel = {
            listing_style = 'tree', -- One of 'list' or 'tree'
            tree_options = { -- Only applies when listing_style is 'tree'
                flatten_dirs = true, -- Flatten dirs that only contain one single dir
                folder_statuses = 'only_folded' -- One of 'never', 'only_folded' or 'always'.
            },
            win_config = { -- See ':h diffview-config-win_config'
                position = 'left',
                width = 35,
                win_opts = {}
            }
        },
        file_history_panel = {
            log_options = { -- See ':h diffview-config-log_options'
                git = {
                    single_file = {diff_merges = 'combined'},
                    multi_file = {diff_merges = 'first-parent'}
                }
            },
            win_config = { -- See ':h diffview-config-win_config'
                position = 'bottom',
                height = 16,
                win_opts = {}
            }
        },
        commit_log_panel = {
            win_config = { -- See ':h diffview-config-win_config'
                win_opts = {}
            }
        },
        default_args = { -- Default args prepended to the arg-list for the listed commands
            DiffviewOpen = {},
            DiffviewFileHistory = {}
        },
        hooks = {}, -- See ':h diffview-config-hooks'
        keymaps = {
            disable_defaults = false, -- Disable the default keymaps
            view = {
                -- The `view` bindings are active in the diff buffers, only when the current
                -- tabpage is a Diffview.
                ['<tab>'] = actions.select_next_entry, -- Open the diff for the next file
                ['<s-tab>'] = actions.select_prev_entry, -- Open the diff for the previous file
                ['gf'] = actions.goto_file, -- Open the file in a new split in the previous tabpage
                ['<C-w><C-f>'] = actions.goto_file_split, -- Open the file in a new split
                ['<C-w>gf'] = actions.goto_file_tab, -- Open the file in a new tabpage
                ['<leader>e'] = actions.focus_files, -- Bring focus to the file panel
                ['<leader>b'] = actions.toggle_files, -- Toggle the file panel.
                ['g<C-x>'] = actions.cycle_layout, -- Cycle through available layouts.
                ['[x'] = actions.prev_conflict, -- In the merge_tool: jump to the previous conflict
                [']x'] = actions.next_conflict, -- In the merge_tool: jump to the next conflict
                ['<leader>co'] = actions.conflict_choose('ours'), -- Choose the OURS version of a conflict
                ['<leader>ct'] = actions.conflict_choose('theirs'), -- Choose the THEIRS version of a conflict
                ['<leader>cb'] = actions.conflict_choose('base'), -- Choose the BASE version of a conflict
                ['<leader>ca'] = actions.conflict_choose('all'), -- Choose all the versions of a conflict
                ['dx'] = actions.conflict_choose('none') -- Delete the conflict region
            },
            diff1 = { --[[ Mappings in single window diff layouts ]] },
            diff2 = { --[[ Mappings in 2-way diff layouts ]] },
            diff3 = {
                -- Mappings in 3-way diff layouts
                {{'n', 'x'}, '2do', actions.diffget('ours')}, -- Obtain the diff hunk from the OURS version of the file
                {{'n', 'x'}, '3do', actions.diffget('theirs')} -- Obtain the diff hunk from the THEIRS version of the file
            },
            diff4 = {
                -- Mappings in 4-way diff layouts
                {{'n', 'x'}, '1do', actions.diffget('base')}, -- Obtain the diff hunk from the BASE version of the file
                {{'n', 'x'}, '2do', actions.diffget('ours')}, -- Obtain the diff hunk from the OURS version of the file
                {{'n', 'x'}, '3do', actions.diffget('theirs')} -- Obtain the diff hunk from the THEIRS version of the file
            },
            file_panel = {
                ['j'] = actions.next_entry, -- Bring the cursor to the next file entry
                ['<down>'] = actions.next_entry,
                ['k'] = actions.prev_entry, -- Bring the cursor to the previous file entry.
                ['<up>'] = actions.prev_entry,
                ['<cr>'] = actions.select_entry, -- Open the diff for the selected entry.
                ['o'] = actions.select_entry,
                ['<2-LeftMouse>'] = actions.select_entry,
                ['-'] = actions.toggle_stage_entry, -- Stage / unstage the selected entry.
                ['S'] = actions.stage_all, -- Stage all entries.
                ['U'] = actions.unstage_all, -- Unstage all entries.
                ['X'] = actions.restore_entry, -- Restore entry to the state on the left side.
                ['R'] = actions.refresh_files, -- Update stats and entries in the file list.
                ['L'] = actions.open_commit_log, -- Open the commit log panel.
                ['<c-b>'] = actions.scroll_view(-0.25), -- Scroll the view up
                ['<c-f>'] = actions.scroll_view(0.25), -- Scroll the view down
                ['<tab>'] = actions.select_next_entry,
                ['<s-tab>'] = actions.select_prev_entry,
                ['gf'] = actions.goto_file,
                ['<C-w><C-f>'] = actions.goto_file_split,
                ['<C-w>gf'] = actions.goto_file_tab,
                ['i'] = actions.listing_style, -- Toggle between 'list' and 'tree' views
                ['f'] = actions.toggle_flatten_dirs, -- Flatten empty subdirectories in tree listing style.
                ['<leader>e'] = actions.focus_files,
                ['<leader>b'] = actions.toggle_files,
                ['g<C-x>'] = actions.cycle_layout,
                ['[x'] = actions.prev_conflict,
                [']x'] = actions.next_conflict
            },
            file_history_panel = {
                ['g!'] = actions.options, -- Open the option panel
                ['<C-A-d>'] = actions.open_in_diffview, -- Open the entry under the cursor in a diffview
                ['y'] = actions.copy_hash, -- Copy the commit hash of the entry under the cursor
                ['L'] = actions.open_commit_log,
                ['zR'] = actions.open_all_folds,
                ['zM'] = actions.close_all_folds,
                ['j'] = actions.next_entry,
                ['<down>'] = actions.next_entry,
                ['k'] = actions.prev_entry,
                ['<up>'] = actions.prev_entry,
                ['<cr>'] = actions.select_entry,
                ['o'] = actions.select_entry,
                ['<2-LeftMouse>'] = actions.select_entry,
                ['<c-b>'] = actions.scroll_view(-0.25),
                ['<c-f>'] = actions.scroll_view(0.25),
                ['<tab>'] = actions.select_next_entry,
                ['<s-tab>'] = actions.select_prev_entry,
                ['gf'] = actions.goto_file,
                ['<C-w><C-f>'] = actions.goto_file_split,
                ['<C-w>gf'] = actions.goto_file_tab,
                ['<leader>e'] = actions.focus_files,
                ['<leader>b'] = actions.toggle_files,
                ['g<C-x>'] = actions.cycle_layout
            },
            option_panel = {
                ['<tab>'] = actions.select_entry,
                ['q'] = actions.close
            }
        }
    })
end

return {
    { -- colorscheme catppuccin
        'catppuccin/nvim',
        name = 'catppuccin',
        enabled = false
    }, { -- colorscheme github-nvim
        'projekt0n/github-nvim-theme',
        name = 'github-theme',
        lazy = false,
        priority = 1000,
        config = function()
            require('github-theme').setup({})
            vim.cmd('set background=light')
            vim.cmd('colorscheme github_light_default')
        end
    }, { -- vim ui improvement
        'stevearc/dressing.nvim'
    }, { -- ui component library
        'MunifTanjim/nui.nvim'
    }, { -- web icons
        'nvim-tree/nvim-web-devicons',
        name = 'nvim-web-devicons',
        opts = {
            override = {
                zsh = {
                    icon = '',
                    color = '#428850',
                    cterm_color = '65',
                    name = 'Zsh'
                }
            },
            -- globally enable different highlight colors per icon (default to true)
            -- if set to false all icons will have the default icon's color
            color_icons = true,
            -- globally enable default icons (default to false)
            -- will get overriden by `get_icons` option
            default = true
        }
    }, { -- show code context in status line
        'SmiteshP/nvim-navic'
    }, { -- show diagnostic messages from lsp in status line
        'nvim-lua/lsp-status.nvim',
        dependencies = {'nvim-lspconfig'},
        config = function()
            local lsp_status = require('lsp-status')
            lsp_status.register_progress()
            lsp_status.config({
                indicator_errors = '❌',
                indicator_warnings = '⚠️ ',
                indicator_info = 'ℹ️ ',
                -- https://emojipedia.org/tips/
                indicator_hint = '💡',
                indicator_ok = '✅'
            })
        end
    }, { -- status line
        'nvim-lualine/lualine.nvim',
        dependencies = {'nvim-web-devicons', 'nvim-navic', 'lsp-status.nvim'},
        event = 'VeryLazy',
        init = function()
            vim.g.lualine_laststatus = vim.o.laststatus
            if vim.fn.argc(-1) > 0 then
                -- set an empty statusline till lualine loads
                vim.o.statusline = ' '
            else
                -- hide the statusline on the starter page
                vim.o.laststatus = 0
            end
        end,
        opts = {
            {
                sections = {
                    lualine_a = {'mode'},
                    lualine_b = {'branch'},
                    lualine_c = {{'filename', symbols = {modified = '●'}}},
                    lualine_x = {
                        {'navic', color_correction = nil, navic_opts = nil}
                    },
                    lualine_y = {'diff', 'diagnostics', 'filetype'},
                    lualine_z = {'progress', 'lsp_progress'}
                },
                options = {
                    section_separators = '',
                    component_separators = '',
                    globalstatus = false
                }
            }
        }
    }, { -- buffer line
        'akinsho/bufferline.nvim',
        dependencies = {'nvim-web-devicons'},
        event = 'VeryLazy',
        keys = function()
            local bufferline = require('bufferline')
            local res = {
                {
                    'bn',
                    '<cmd>BufferLineMoveNext<cr>',
                    mode = {'n'},
                    silent = true,
                    noremap = true,
                    desc = 'Move buffer to next position'
                }, {
                    'bp',
                    '<cmd>BufferLineMovePrev<cr>',
                    mode = {'n'},
                    silent = true,
                    noremap = true,
                    desc = 'Move buffer to prev position'
                }
            }
            for i = 1, 10 do
                local j = i % 10
                table.insert(res, {
                    'b' .. j,
                    function() bufferline.go_to_buffer(i) end,
                    desc = 'Goto buffer ' .. i
                })
            end
            return res
        end,
        opts = {
            options = {
                offsets = {
                    filetype = 'NvimTree',
                    text = 'FileExplorer',
                    highlight = 'Directory',
                    separator = true
                },
                hover = {enabled = true, delay = 200, reveal = {'close'}},
                numbers = function(opts)
                    if vim.api.nvim_get_current_buf() == opts.id then
                        return ''
                    end
                    -- return string.format('%s|', opts.raise(opts.ordinal))
                    return string.format('%s|', opts.ordinal)
                end,
                highlights = {
                    buffer_selected = {
                        gui = 'underline',
                        bold = true,
                        italic = true
                    }
                }
            }
        },
        config = function(_, opts)
            require('bufferline').setup(opts)
            -- Fix bufferline when restoring a session
            vim.api.nvim_create_autocmd({'BufAdd', 'BufDelete'}, {
                callback = function()
                    vim.schedule(function()
                        pcall(nvim_bufferline)
                    end)
                end
            })
        end
    }, { -- sidebar with lsp symbols
        'liuchengxu/vista.vim',
        dependencies = {'nvim-lspconfig'},
        cmd = {'Vista'},
        keys = {
            {
                '<C-k>',
                '<cmd>Vista!!<cr>',
                mode = {'n', 'i'},
                silent = true,
                noremap = true,
                desc = 'Show sidebar with lsp symbols'
            }
        },
        init = function()
            vim.g.vista_default_executive = 'nvim_lsp'
            vim.g.vista_sidebar_width = 50
            vim.g.vista_executive_for = {cpp = 'nvim_lsp', rs = 'nvim_lsp'}
        end
    }, { -- toggle terminal
        'akinsho/toggleterm.nvim',
        event = 'VeryLazy',
        config = function()
            require('toggleterm').setup({
                size = function(term)
                    if term.direction == 'horizontal' then
                        return 30
                    elseif term.direction == 'vertical' then
                        return vim.o.columns * 0.5
                    end
                end,
                open_mapping = [[<c-j>]],
                direction = 'vertical'
            })
            function _G.set_terminal_keymaps()
                local opts = {noremap = true}
                vim.api.nvim_buf_set_keymap(0, 't', '<leader><esc>',
                                            [[<C-\><C-n>]], opts)
                vim.api.nvim_buf_set_keymap(0, 't', '<C-Left>',
                                            [[<C-\><C-n><C-W>h]], opts)
                vim.api.nvim_buf_set_keymap(0, 't', '<C-Right>',
                                            [[<C-\><C-n><C-W>l]], opts)
            end
            vim.cmd('autocmd! TermOpen term://* lua set_terminal_keymaps()')
        end
    }, { -- terminal agent sessions
        'suemi994/multi-agents.nvim',
        main = 'multi-agents',
        cmd = {
            'OpenAgent', 'OpenFloat', 'OpenVertical', 'OpenHorizontal',
            'ListAgent', 'SelectAgent', 'ToggleAgent', 'ReshapeAgent',
            'CloseAgent', 'ExplainCode'
        },
        keys = {
            {
                '<C-a>',
                '<cmd>ToggleAgent<cr>',
                silent = true,
                noremap = true,
                desc = 'Toggle the selected agent terminal',
                mode = {'n', 't'}
            }, {
                '<leader>ae',
                '<cmd>ExplainCode<cr>',
                silent = true,
                desc = 'Explain selected code',
                mode = 'x'
            }
        },
        opts = {
            command = 'proxychains4 -q agy',
            keymaps = {toggle = {normal = false, terminal = false}},
            env = {
                --  ALL_PROXY = 'http://192.168.100.1:7890',
                -- NO_PROXY = 'localhost,127.0.0.1,192.168.100.0/24'
            },
            git = {use_git_root = false},
            window = {
                mode = 'float',
                vertical = {side = 'right', split_ratio = 0.5},
                float = {
                    width = '95%',
                    height = '95%',
                    row = 'center',
                    col = 'center',
                    relative = 'editor',
                    border = 'rounded'
                }
            }
        }
    }, { -- show diagnostics info in window
        'folke/trouble.nvim',
        cmd = 'Trouble',
        keys = {
            {
                '<C-d>',
                '<cmd>Trouble diagnostics toggle<cr>',
                mode = {'n', 'i'},
                silent = true,
                noremap = true,
                desc = 'Show diagnostics messages in sidebar window'
            }
        },
        opts = {
            win = {
                type = 'split',
                relative = 'editor',
                position = 'right',
                size = 80
            }
        }
    }, { -- file explorer tree
        'nvim-tree/nvim-tree.lua',
        dependencies = {'nvim-web-devicons'},
        keys = {
            {
                '<C-n>',
                '<cmd>:NvimTreeToggle<cr>',
                mode = {'n', 'i'},
                desc = 'Show file tree in sidebar'
            }
        },
        opts = {
            sort = {sorter = 'case_sensitive'},
            view = {width = 40},
            renderer = {group_empty = true},
            filters = {dotfiles = true}
        },
        config = function(_, opts)
            vim.g.loaded_netrw = 1
            vim.g.loaded_netrwPlugin = 1
            vim.opt.termguicolors = true
            require('nvim-tree').setup(opts)
        end
    }, { -- git diff view
        'sindrets/diffview.nvim',
        dependencies = {'nvim-web-devicons'},
        cmd = {'DiffviewToggleFiles', 'DiffviewFileHistory'},
        config = setup_diffview
    }, {
        'MeanderingProgrammer/render-markdown.nvim',
        dependencies = {
            'nvim-treesitter/nvim-treesitter', 'nvim-tree/nvim-web-devicons'
        },
        opts = {}
    }
}
