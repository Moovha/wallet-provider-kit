// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.23;

contract SoakCounter {
    uint256 public calls;
    uint256 public immutable seed;
    mapping(uint256 => uint256) public scratch;
    mapping(address => mapping(uint256 => uint256)) public executions;
    event Executed(address indexed wallet, uint256 indexed ordinal);

    constructor(uint256 workloadSeed) { seed = workloadSeed; }

    function work(uint256 value) external payable {
        uint256 ordinal = value - 1;
        uint256 scenario = ordinal + seed;
        bool ordinary = scenario % 211 != 17 && scenario % 53 != 9 && scenario % 97 != 11;
        require(!ordinary || (scenario % 31 != 7 && scenario % 17 != 5), "fixture revert");
        if (ordinary && scenario % 13 != 3 && scenario % 3 == 2) {
            for (uint256 i; i < 4; i++) scratch[value * 4 + i] = value + i;
        }
        calls++;
        executions[msg.sender][ordinal]++;
        emit Executed(msg.sender, ordinal);
    }
}

// Model a fixed L1 gas component while the local L2 base fee changes.
contract SoakL1FeeOracle {
    function getL1Fee(bytes calldata) external view returns (uint256) {
        return 2_000 * block.basefee;
    }
}

interface SoakEntryPointDeposit {
    function balanceOf(address account) external view returns (uint256);
}

interface SoakPaymasterWithdrawal {
    function withdrawTo(address payable recipient, uint256 amount) external;
}

contract SoakPaymasterController {
    address private immutable owner = msg.sender;

    function drain(address entryPoint, address paymaster) external {
        require(msg.sender == owner);
        SoakEntryPointDeposit deposit = SoakEntryPointDeposit(entryPoint);
        uint256 amount = deposit.balanceOf(paymaster);
        require(amount > 0);
        SoakPaymasterWithdrawal(paymaster).withdrawTo(payable(owner), amount);
        require(deposit.balanceOf(paymaster) == 0);
    }
}

contract SoakToken {
    address private immutable minter = msg.sender;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address account, uint256 amount) external {
        require(msg.sender == minter);
        balanceOf[account] += amount;
        emit Transfer(address(0), account, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        require(amount == 0 || allowance[msg.sender][spender] == 0);
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external {
        move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        move(from, to, amount);
    }

    function move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

contract SoakSwap {
    struct Quote {
        uint256 assetsIn;
        uint256 assetsOut;
        uint256 amountOut;
        uint48 quotedAt;
        uint48 deadline;
        uint16 slippageBps;
    }

    struct Request {
        address tokenIn;
        address tokenOut;
        address sourceVault;
        address destinationVault;
        uint256 amount;
        uint8 protocol;
        bytes path;
        Quote quote;
    }

    struct Pool {
        address currency0;
        address currency1;
        uint24 fee;
        int24 spacing;
        address hooks;
    }

    struct Step {
        address adapter;
        address tokenOut;
        bytes data;
    }

    SoakToken private immutable input;
    SoakToken private immutable output;
    address private immutable intermediate;
    event AtomicSwap(
        address indexed account,
        address indexed tokenIn,
        address indexed tokenOut,
        address sourceVault,
        address destinationVault,
        uint256 amountIn,
        uint256 assetsIn,
        uint256 assetsOut,
        uint256 amountOut
    );

    constructor(SoakToken tokenIn, SoakToken tokenOut, address middle) {
        input = tokenIn;
        output = tokenOut;
        intermediate = middle;
    }

    function execute(Request calldata request) external {
        require(request.tokenIn == address(input) && request.tokenOut == address(output));
        require(request.sourceVault == address(0) && request.destinationVault == address(0));
        uint256 amount = request.amount;
        Quote calldata quote = request.quote;
        require(amount > 0 && quote.assetsIn == amount && quote.assetsOut == amount && quote.amountOut == amount);
        require(quote.quotedAt <= block.timestamp && block.timestamp <= quote.deadline && quote.slippageBps == 50);
        validatePath(request.protocol, request.path);
        require(input.allowance(msg.sender, address(this)) == amount);
        input.transferFrom(msg.sender, address(this), amount);
        output.transfer(msg.sender, amount);
        emit AtomicSwap(
            msg.sender, address(input), address(output), address(0), address(0), amount, amount, amount, amount
        );
    }

    function validatePath(uint8 protocol, bytes calldata path) private view {
        if (protocol == 3) {
            require(path.length == 66);
            require(address(bytes20(path[:20])) == address(input) && address(bytes20(path[23:43])) == intermediate);
            require(
                address(bytes20(path[46:])) == address(output) && uint24(bytes3(path[20:23])) == 500
                    && uint24(bytes3(path[43:46])) == 3000
            );
        } else if (protocol == 4) {
            Pool[] memory pools = abi.decode(path, (Pool[]));
            require(pools.length == 2);
            require(matches(pools[0], address(input), intermediate) && matches(pools[1], intermediate, address(output)));
        } else {
            require(protocol == 5);
            Step[] memory steps = abi.decode(path, (Step[]));
            require(steps.length == 2);
            require(
                steps[0].adapter == address(input) && steps[0].tokenOut == intermediate
                    && abi.decode(steps[0].data, (uint24)) == 500
            );
            require(
                steps[1].adapter == address(output) && steps[1].tokenOut == address(output)
                    && abi.decode(steps[1].data, (int24)) == 60
            );
        }
    }

    function matches(Pool memory pool, address a, address b) private pure returns (bool) {
        return pool.currency0 == (a < b ? a : b) && pool.currency1 == (a < b ? b : a) && pool.fee == 3000
            && pool.spacing == 60 && pool.hooks == address(0);
    }
}
